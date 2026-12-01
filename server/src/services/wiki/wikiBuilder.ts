/**
 * Wiki builder — turns what the feeds have already stored into notes
 * (docs/Wiki-Knowledge.md, step 2).
 *
 * It reads `feed_events` (email, calendar, chat) for one user and writes
 * person, company, meeting and group notes through `wikiStore.writeNote`,
 * linked to each other with `[[Title]]`. It does not fetch anything and does
 * not touch the feed code: the feeds store, the wiki builds.
 *
 * No model is used here. Every line in a built note is a fact read straight
 * from a stored item, so a rebuild gives the same notes every time.
 *
 * Junk is kept out at the door (Wiki-Knowledge.md §7):
 *   - no note per email;
 *   - a person gets a note only when the user dealt with them: an email
 *     thread the user wrote in, a meeting they shared, a direct chat, or two
 *     or more messages in a shared chat space;
 *   - no-reply, notification and bulk senders never get a note.
 *
 * `buildNotes` is pure (stored items in, notes out) so it can be tested and
 * dry-run; `rebuildWikiForUser` loads the items and writes the notes.
 */
import { SENSITIVE_FIELD } from './wikiStructure';
import prisma from '../../db/prisma';
import { cleanTitle, titleKey, wikiLink } from './wikiLinks';
import { writeNote, retireNote, mergeNotes, listSources, IdentityConflict, WIKI_GENERATION, type NoteInput } from './wikiStore';

import { prunedAndUnchanged, unchangedNote, citationsOf } from './wikiSync';
import { skipsWikiWork } from './knowledgeModel';

export const BUILDER_ACTOR = 'wiki_builder';
const LIST_LIMIT = 15;
const BIG_MEETING = 25;

export interface StoredItem {
  id: string;
  sourceType: string;
  at: Date;
  payload: Record<string, any>;
}

export interface BuildContext {
  userName: string | null;
  userEmail: string | null;
  /** Names already known for an address (from the existing contact records). */
  knownNames?: Map<string, string>;
  /** Phones already known for an address. */
  knownPhones?: Map<string, string>;
  /** The moment of the build; defaults to now. Later dates are upcoming, not contact. */
  now?: Date;
  /** Groups of addresses the user has said are one person (`email:a@x.com`); the only merge that needs no other evidence. */
  confirmedSame?: string[][];
  /** A company's real name by its address domain, where it is known (wikiCompanyNames). */
  companyNames?: Map<string, string>;
  /**
   * Integration records by the email address they carry (founder, 24 Nov: "merge directory into people
   * and always do the same where you can"). A person whose address matches gets the record's facts.
   */
  records?: Map<string, PersonRecord[]>;
  /** Names a record field may link to (people in integration rows, business units, companies): lower case → title. */
  linkable?: Map<string, string>;
  /** Integration rows set as companies in the wizard, by web domain (§0.32). */
  companyRecords?: Map<string, PersonRecord[]>;
  /**
   * Person rows that carry no address (1 Dec, "nothing should be missed from wiki"): a row of a person
   * directory with the email left empty. Each gets a People note by its own source, never by a name.
   */
  unaddressed?: PersonRecord[];
}

/** One integration row about a person, as landed in the Wiki's sources: which integration, its name, its fields. */
export interface PersonRecord {
  integration: string;
  title: string;
  fields: Record<string, string>;
  /** The Wiki source the row is; the person note cites it. */
  sourceId?: string;
}

/** What an integration row is, as set in the integration wizard (contract with the Integration session, §0.32). */
export const RECORD_ENTITIES = ['person', 'company', 'project', 'commitment', 'decision', 'document', 'topic', 'meeting', 'none'] as const;
export type RecordEntity = typeof RECORD_ENTITIES[number];

/** A row's entity: the wizard's choice, else (rows landed before the wizard asked) a person when it carries an email. */
export function entityOf(details: any, fields: Record<string, string>): RecordEntity {
  const e = details?.entity;
  if (typeof e === 'string' && (RECORD_ENTITIES as readonly string[]).includes(e)) return e as RecordEntity;
  return Object.values(fields).some((v) => emailsIn(v).length > 0) ? 'person' : 'none';
}

/** A web domain a company row names: a website or domain field, else its email's domain. Lower case, no www. */
export function recordDomain(fields: Record<string, string>): string | null {
  for (const [k, v] of Object.entries(fields)) {
    if (!/web|site|url|domain/i.test(k) || !v.trim()) continue;
    const host = v.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[\/?#:]/)[0].replace(/^www\./, '');
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return host;
  }
  const email = Object.values(fields).flatMap(emailsIn)[0];
  const d = email ? email.split('@')[1] : null;
  return d && !GENERIC_DOMAINS.has(d) ? d : null;
}

/** Fields not repeated on the person note: the address it was matched by, and links that only work inside the source. */
const RECORD_FIELDS_LEFT_OUT = /^(e-?mail|email_?address|profile_?picture|photo|avatar|image)$/i;
const EMAIL_VALUE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The addresses a field value holds: one, or several joined by ';', ',' or spaces (found live 1 Dec: "a@x.com;b@y.com"). */
export function emailsIn(v: string): string[] {
  return String(v ?? '').split(/[;,\s]+/).map((x) => x.trim().toLowerCase()).filter((x) => EMAIL_VALUE.test(x));
}

/** The records that carry one of these addresses, each once, in a stable order. */
export function recordsFor(emails: string[], records?: Map<string, PersonRecord[]>): PersonRecord[] {
  if (!records) return [];
  const seen = new Map<string, PersonRecord>();
  for (const e of emails) for (const r of records.get(e.toLowerCase()) ?? []) seen.set(r.title, r);
  return [...seen.values()].sort((a, b) => a.integration.localeCompare(b.integration) || a.title.localeCompare(b.title));
}

/** The name a record gives its person: a name field, else the record title after the integration prefix. */
export function recordName(r: PersonRecord): string {
  const field = Object.entries(r.fields).find(([k, v]) => /^(full_?)?name$|^employee_?name$|^display_?name$/i.test(k) && v.trim())?.[1];
  // Sources are titled by the name alone (D-313); older record pages had the integration's name in front.
  const title = r.title.includes(' · ') ? r.title.split(' · ').slice(1).join(' · ') : r.title;
  return noteTitle(field ?? title);
}

/**
 * The people known only from integration records: every address carried by a named record that no person
 * built from the user's own mail, meetings or chat already holds. One per address, titled by the record's
 * name; a name already taken gets the address added so two people never share a note (§0.13.2).
 */
export function recordOnlyPeople(knownEmails: Iterable<string>, records: Map<string, PersonRecord[]> | undefined, usedTitles: Set<string>):
    Array<{ email: string; title: string; records: PersonRecord[] }> {
  if (!records) return [];
  const known = new Set([...knownEmails].map((e) => e.toLowerCase()));
  const out: Array<{ email: string; title: string; records: PersonRecord[] }> = [];
  const taken = new Set(usedTitles);
  // A record carrying two addresses is one person: once one address placed it, the other adds nothing.
  const placed = new Set<string>();
  for (const e of known) for (const r of records.get(e) ?? []) placed.add(r.sourceId ?? r.title);
  for (const email of [...records.keys()].sort()) {
    if (known.has(email) || isJunkAddress(email) || isRoleAddress(email)) continue;
    const recs = recordsFor([email], records).filter((r) => !placed.has(r.sourceId ?? r.title));
    if (!recs.length) continue;
    recs.forEach((r) => placed.add(r.sourceId ?? r.title));
    const name = recs.map(recordName).find(Boolean);
    if (!name) continue;
    const title = taken.has(titleKey(name)) ? `${name} (${email})` : name;
    taken.add(titleKey(title));
    out.push({ email, title, records: recs });
  }
  return out;
}

/**
 * Person rows with no address (1 Dec 2026, "nothing should be missed from wiki"): one note per row that names
 * someone and is a landed source. A name already taken gets the integration's name added, then the row's source.
 */
export function unaddressedPeople(rows: PersonRecord[] | undefined, usedTitles: Set<string>, alsoTaken: Set<string> = new Set()):
    Array<{ title: string; record: PersonRecord }> {
  const taken = new Set([...usedTitles, ...alsoTaken]);
  const out: Array<{ title: string; record: PersonRecord }> = [];
  for (const r of [...(rows ?? [])].sort((a, b) => String(a.sourceId).localeCompare(String(b.sourceId)))) {
    if (!r.sourceId) continue;
    const name = recordName(r);
    if (!name) continue;
    let title = taken.has(titleKey(name)) ? `${name} (${r.integration})` : name;
    if (taken.has(titleKey(title))) title = `${name} (${r.sourceId})`;
    taken.add(titleKey(title));
    out.push({ title, record: r });
  }
  return out;
}

/** The fields a record adds to a person note, in the record's own order. */
export function recordFacts(r: PersonRecord): Array<[string, string]> {
  return Object.entries(r.fields)
    .filter(([k, v]) => !RECORD_FIELDS_LEFT_OUT.test(k) && !SENSITIVE_FIELD.test(k) && typeof v === 'string' && v.trim() !== '')
    .map(([k, v]) => [k, v.trim()]);
}

/** A field's value as the note shows it: a link when it names a person, business unit or company the Wiki knows. */
export function factValue(v: string, linkable?: Map<string, string>): string {
  const t = linkable?.get(v.trim().toLowerCase());
  return t ? wikiLink(t) : v;
}

export type BuiltNote = Omit<NoteInput, 'clientNumber' | 'userId' | 'actor'>;

const GENERIC_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com',
  'live.com', 'aol.com', 'protonmail.com', 'proton.me', 'msn.com', 'me.com',
]);
const JUNK_LOCAL = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|microsoftexchange[a-z0-9]*|bounces?|notifications?|notify|newsletter|news|alerts?|updates?|info|marketing|promo|billing-noreply|calendar-notification|drive-shares-(dm-)?noreply|comments-noreply)([+.\-_].*)?$/i;
const JUNK_DOMAIN = /(^|\.)(resource\.calendar\.google\.com|group\.calendar\.google\.com|calendar\.google\.com|bounces?\..*|noreply\..*|mailchimp\.com|sendgrid\.net|amazonses\.com)$/i;

export interface Address {
  email: string;
  name: string | null;
}

/** Parse `Name <a@b.com>, c@d.com` into addresses. */
export function parseAddresses(raw: unknown): Address[] {
  if (Array.isArray(raw)) return raw.flatMap((r) => parseAddresses(r));
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const out: Address[] = [];
  for (const part of raw.match(/(?:"[^"]*"|[^,])+/g) ?? []) {
    const m = part.match(/^\s*"?([^"<]*?)"?\s*<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/);
    const email = (m ? m[2] : part.match(/[^\s<>"']+@[^\s<>"']+/)?.[0] ?? '').toLowerCase();
    if (!email) continue;
    const name = m ? m[1].trim() : '';
    out.push({ email, name: name && !name.includes('@') ? name : null });
  }
  return out;
}

export function isJunkAddress(email: string): boolean {
  const [local, domain = ''] = email.split('@');
  return JUNK_LOCAL.test(local) || JUNK_DOMAIN.test(domain);
}

function domainOf(email: string): string {
  return email.split('@')[1] ?? '';
}

/** `tmcltd.com` and `tmcltd.ai` are one organisation: the label left of the ending. */
export function orgLabel(domain: string): string {
  const parts = domain.toLowerCase().split('.');
  parts.pop();
  if (parts.length > 1 && ['com', 'co', 'net', 'org', 'edu', 'gov', 'ac'].includes(parts[parts.length - 1])) parts.pop();
  return parts[parts.length - 1] ?? domain;
}

const ROLE_WORDS = new Set([
  'all', 'hr', 'account', 'accounts', 'admin', 'support', 'leadership', 'council', 'exec', 'team', 'info', 'sales',
  'finance', 'helpdesk', 'service', 'services', 'billing', 'office', 'hod', 'func', 'meeting', 'dept', 'careers',
  'jobs', 'contact', 'hello', 'enquiries', 'inquiries', 'procurement', 'payroll', 'recruitment', 'everyone',
]);

/** A shared mailbox or mailing list (hr@, accounts@, ph.all@), not a person. */
export function isRoleAddress(email: string): boolean {
  const local = email.split('@')[0].toLowerCase();
  return /^(entire|all[.\-_]|everyone)/.test(local) || local.split(/[._\-+]+/).some((t) => ROLE_WORDS.has(t));
}

/** A chat sender that is an app or has no name, not a person. */
function isChatNonPerson(name: string): boolean {
  return /^users[ /]\d+$/i.test(name) || /\bbot\b/i.test(name) || /^google /i.test(name);
}

/** `Ali, Shamuel` → `Shamuel Ali`. */
function fixNameOrder(name: string): string {
  const m = name.match(/^([^,]+),\s*([^,]+)$/);
  return m ? `${m[2].trim()} ${m[1].trim()}` : name;
}

function tokens(name: string): string[] {
  return titleKey(name).split(/[^a-z0-9]+/).filter(Boolean);
}

/** `salman.sohail@x.com` → `Salman Sohail`: the last resort when no name is known. */
export function nameFromEmail(email: string): string {
  return email
    .split('@')[0]
    .split(/[._\-+]+/)
    .filter((p) => p && !/^\d+$/.test(p))
    .map((p) => p[0].toUpperCase() + p.slice(1).toLowerCase())
    .join(' ');
}

/** A title that can be linked to: no `[`, `]`, `|` or `#`. */
export function noteTitle(raw: string): string {
  // Quotes around a display name (`'Anil Singh'`) are not part of the name.
  return cleanTitle((raw ?? '').replace(/[\[\]|#^]/g, ' ').replace(/^['"‘’“”\s]+|['"‘’“”\s]+$/g, ''));
}

/** Date in Pakistan time, `YYYY-MM-DD`. */
function day(d: Date): string {
  return new Date(d.getTime() + 5 * 3600 * 1000).toISOString().slice(0, 10);
}

interface PersonDraft {
  title: string;
  emails: Map<string, number>;
  names: Map<string, number>;
  first: Date;
  last: Date;
  reasons: Set<string>;
  threads: Map<string, { subject: string; last: Date; count: number }>;
  meetings: Map<string, { count: number; last: Date }>;
  groups: Map<string, { count: number; last: Date }>;
  directChats: number;
  spaceMessages: number;
  sources: Array<{ id: string; at: Date }>;
  /** Titles of other people with the same name who were NOT merged, for want of evidence. */
  possiblySame: Set<string>;
}

function bump<K>(m: Map<K, number>, k: K, n = 1): void {
  m.set(k, (m.get(k) ?? 0) + n);
}
function top<K>(m: Map<K, number>): K | undefined {
  return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}
/** Every source a note was learned from, each once, newest first. */
function citedSources(src: Array<{ id: string; at: Date }>): string[] {
  return [...new Set([...src].sort((a, b) => b.at.getTime() - a.at.getTime()).map((s) => s.id))];
}

function lastOf(m: { dates: Date[] }): number {
  return m.dates.reduce((t, d) => Math.max(t, d.getTime()), 0);
}

/** Stored items in, notes out. Pure. */
export function buildNotes(items: StoredItem[], ctx: BuildContext): BuiltNote[] {
  const ownKey = titleKey(ctx.userName ?? '');
  const now = (ctx.now ?? new Date()).getTime();
  const own = new Set<string>();
  if (ctx.userEmail) own.add(ctx.userEmail.toLowerCase());
  for (const it of items) {
    if (it.sourceType !== 'gmail') continue;
    const labels: string[] = Array.isArray(it.payload.labels) ? it.payload.labels : [];
    if (labels.includes('SENT')) for (const a of parseAddresses(it.payload.from)) own.add(a.email);
  }
  const ownIds = new Set([...own].map((e) => `${e.split('@')[0]}@${orgLabel(domainOf(e))}`));
  const isOther = (email: string) =>
    !own.has(email) &&
    !ownIds.has(`${email.split('@')[0]}@${orgLabel(domainOf(email))}`) &&
    !isJunkAddress(email) &&
    !isRoleAddress(email);
  const INVITE = /^(updated invitation|invitation|accepted|declined|tentatively accepted|canceled event|cancelled event|new event)\b.*:/i;

  // ── People, found by address or (chat only) by name ──────────────────
  const byEmail = new Map<string, PersonDraft>();
  const byName = new Map<string, PersonDraft>();
  const seenNames = new Map<string, Map<string, number>>();
  const noteName = (a: Address) => {
    if (!a.name) return;
    if (!seenNames.has(a.email)) seenNames.set(a.email, new Map());
    bump(seenNames.get(a.email)!, a.name);
  };
  const newDraft = (at: Date): PersonDraft => ({
    title: '', emails: new Map(), names: new Map(), first: at, last: at, reasons: new Set(),
    threads: new Map(), meetings: new Map(), groups: new Map(), directChats: 0, spaceMessages: 0, sources: [], possiblySame: new Set(),
  });
  const touch = (p: PersonDraft, it: StoredItem) => {
    if (it.at < p.first) p.first = it.at;
    if (it.at > p.last && it.at.getTime() <= now) p.last = it.at;
    p.sources.push({ id: it.id, at: it.at });
  };
  const personFor = (email: string, at: Date): PersonDraft => {
    let p = byEmail.get(email);
    if (!p) {
      p = newDraft(at);
      byEmail.set(email, p);
    }
    bump(p.emails, email);
    return p;
  };

  // Email: only threads the user wrote in.
  const threads = new Map<string, StoredItem[]>();
  for (const it of items) {
    if (it.sourceType !== 'gmail') continue;
    for (const a of [...parseAddresses(it.payload.from), ...parseAddresses(it.payload.to), ...parseAddresses(it.payload.cc)]) noteName(a);
    if (it.payload.fromName) for (const a of parseAddresses(it.payload.from)) noteName({ email: a.email, name: String(it.payload.fromName) });
    const key = String(it.payload.threadId ?? it.id);
    if (!threads.has(key)) threads.set(key, []);
    threads.get(key)!.push(it);
  }
  for (const [threadId, msgs] of threads) {
    const engaged = msgs.some((m) => {
      const labels: string[] = Array.isArray(m.payload.labels) ? m.payload.labels : [];
      return m.payload.userRepliedThread === true || labels.includes('SENT') || parseAddresses(m.payload.from).some((a) => own.has(a.email));
    });
    if (!engaged) continue;
    const last = msgs.reduce((a, b) => (a.at > b.at ? a : b));
    const subject = cleanTitle(String(last.payload.subject ?? '').replace(/^((re|fwd?|fw)\s*:\s*)+/i, '')) || '(no subject)';
    if (INVITE.test(subject)) continue; // calendar mail: the meeting note covers it
    for (const m of msgs) {
      const people = [...parseAddresses(m.payload.from), ...parseAddresses(m.payload.to), ...parseAddresses(m.payload.cc)];
      for (const email of new Set(people.map((a) => a.email).filter(isOther))) {
        const p = personFor(email, m.at);
        touch(p, m);
        p.reasons.add('email');
        const t = p.threads.get(threadId) ?? { subject, last: m.at, count: 0 };
        t.count += 1;
        if (m.at > t.last) t.last = m.at;
        p.threads.set(threadId, t);
      }
    }
  }

  // Calendar: one meeting note per title (a recurring meeting is one note).
  interface MeetingDraft {
    title: string; dates: Date[]; attendees: Set<string>; organizers: Set<string>;
    link: string | null; description: string | null; big: boolean; sources: Array<{ id: string; at: Date }>;
    /** The calendar series behind it (Google's event id without the instance suffix): its permanent identity. */
    series: Set<string>;
    /** What the Meeting Assistant recorded of its occurrences (minutes, decisions, action items). */
    transcripts: Array<{ at: Date; minutes: string | null; decisions: string[]; actionItems: Array<{ title: string; ownerName?: string | null; state?: string }> }>;
  }
  const meetings = new Map<string, MeetingDraft>();
  const seenOccurrences = new Set<string>();
  for (const it of items) {
    if (it.sourceType !== 'gcal') continue;
    const title = noteTitle(String(it.payload.title ?? ''));
    if (!title) continue;
    const organizer = parseAddresses(it.payload.organizer).map((a) => a.email);
    const others = [...new Set([...parseAddresses(it.payload.attendees).map((a) => a.email), ...organizer])].filter(isOther);
    if (others.length === 0) continue;
    const start = new Date(it.payload.start ?? it.at);
    const when = Number.isNaN(start.getTime()) ? it.at : start;
    const key = titleKey(title);
    const occurrence = `${key}|${it.payload.eventId ?? ''}|${when.toISOString()}`;
    const repeat = seenOccurrences.has(occurrence);
    seenOccurrences.add(occurrence);
    const m = meetings.get(key) ?? { title, dates: [], attendees: new Set<string>(), organizers: new Set<string>(), link: null, description: null, big: false, sources: [], series: new Set<string>(), transcripts: [] };
    if (!repeat) m.dates.push(when);
    m.sources.push({ id: it.id, at: when });
    // A recurring event's instances are `<series>_<start>`: the series is the meeting's identity.
    if (it.payload.eventId) m.series.add(String(it.payload.eventId).split('_')[0]);
    if (it.payload.link) m.link = String(it.payload.link);
    if (it.payload.description) m.description = String(it.payload.description).slice(0, 1500);
    if (others.length > BIG_MEETING) m.big = true;
    else for (const e of others) m.attendees.add(e);
    for (const e of organizer.filter(isOther)) m.organizers.add(e);
    meetings.set(key, m);
    if (others.length > BIG_MEETING) continue;
    for (const email of others) {
      const p = personFor(email, when);
      touch(p, { ...it, at: when });
      p.reasons.add('meeting');
      const pm = p.meetings.get(key) ?? { count: 0, last: when };
      if (!repeat) pm.count += 1;
      if (when > pm.last) pm.last = when;
      p.meetings.set(key, pm);
    }
  }

  // Chat: a group note per shared space; people by name (chat carries no address).
  // One calendar series is one meeting, whatever its title became (a meeting renamed mid-series, or
  // a title that carries the date). Drafts that share a series are folded into the one held last;
  // every key keeps pointing at it, so a person's list of meetings links to the surviving title.
  const bySeries = new Map<string, MeetingDraft>();
  for (const [key, m] of [...meetings.entries()].sort((a, b) => lastOf(b[1]) - lastOf(a[1]))) {
    const into = [...m.series].map((x) => bySeries.get(x)).find((d) => d && d !== m);
    if (into) {
      into.dates.push(...m.dates);
      for (const e of m.attendees) into.attendees.add(e);
      for (const e of m.organizers) into.organizers.add(e);
      into.sources.push(...m.sources);
      into.big = into.big || m.big;
      into.link = into.link ?? m.link;
      into.description = into.description ?? m.description;
      for (const x of m.series) into.series.add(x);
      into.transcripts.push(...m.transcripts);
      meetings.set(key, into);
    }
    const owner = into ?? m;
    for (const x of owner.series) bySeries.set(x, owner);
  }
  // Transcripts (the Meeting Assistant's records) belong to their meeting: by its calendar series, else
  // by its title. A recorded meeting with no calendar entry is a meeting note of its own.
  for (const it of items) {
    if (it.sourceType !== 'meet_transcript') continue;
    const series = it.payload.series ? String(it.payload.series) : null;
    const title = noteTitle(String(it.payload.title ?? '')) || `Meeting on ${day(it.at)}`;
    let m = (series ? bySeries.get(series) : undefined) ?? meetings.get(titleKey(title));
    if (!m) {
      m = { title, dates: [it.at], attendees: new Set<string>(), organizers: new Set<string>(), link: null, description: null, big: false, sources: [], series: new Set<string>(series ? [series] : []), transcripts: [] };
      for (const p of Array.isArray(it.payload.people) ? it.payload.people : []) if (p?.email && isOther(String(p.email))) m.attendees.add(String(p.email).toLowerCase());
      meetings.set(titleKey(title), m);
      if (series) bySeries.set(series, m);
    }
    m.sources.push({ id: it.id, at: it.at });
    m.transcripts.push({
      at: it.at,
      minutes: it.payload.minutes ? String(it.payload.minutes) : null,
      decisions: Array.isArray(it.payload.decisions) ? it.payload.decisions.map(String) : [],
      actionItems: Array.isArray(it.payload.actionItems) ? it.payload.actionItems : [],
    });
  }
  interface GroupDraft { title: string; space: string; members: Map<string, number>; messages: number; last: Date; sources: Array<{ id: string; at: Date }> }
  const groups = new Map<string, GroupDraft>();
  const chatPeople = new Map<string, { name: string; items: StoredItem[]; direct: number; spaces: Map<string, { count: number; last: Date }> }>();
  for (const it of items) {
    if (it.sourceType !== 'gchat') continue;
    const sender = noteTitle(String(it.payload.senderDisplayName ?? ''));
    const isSpace = it.payload.spaceType === 'SPACE';
    const spaceTitle = isSpace ? noteTitle(String(it.payload.spaceDisplayName ?? '')) : '';
    const gKey = titleKey(spaceTitle);
    // A chat opened for one meeting (`Title - Aug 7`) is not a standing group.
    const standing = isSpace && spaceTitle && !/ - [A-Z][a-z]{2} \d{1,2}$/.test(spaceTitle);
    if (standing) {
      const g = groups.get(gKey) ?? { title: spaceTitle, space: String(it.payload.spaceName ?? ''), members: new Map<string, number>(), messages: 0, last: it.at, sources: [] };
      g.messages += 1;
      if (it.at > g.last) g.last = it.at;
      g.sources.push({ id: it.id, at: it.at });
      if (sender && titleKey(sender) !== ownKey && !isChatNonPerson(sender)) bump(g.members, titleKey(sender));
      groups.set(gKey, g);
    }
    if (!sender || titleKey(sender) === ownKey || isChatNonPerson(sender)) continue;
    const c = chatPeople.get(titleKey(sender)) ?? { name: sender, items: [], direct: 0, spaces: new Map<string, { count: number; last: Date }>() };
    c.items.push(it);
    if (standing) {
      const s = c.spaces.get(gKey) ?? { count: 0, last: it.at };
      s.count += 1;
      if (it.at > s.last) s.last = it.at;
      c.spaces.set(gKey, s);
    } else if (!isSpace) c.direct += 1;
    chatPeople.set(titleKey(sender), c);
  }

  const chatTitle = new Map<string, string>();
  const mergeInto = (into: PersonDraft, p: PersonDraft) => {
    for (const [e, n] of p.emails) bump(into.emails, e, n);
    for (const r of p.reasons) into.reasons.add(r);
    for (const [k, v] of p.threads) {
      const cur = into.threads.get(k);
      into.threads.set(k, cur ? { ...cur, count: Math.max(cur.count, v.count), last: cur.last > v.last ? cur.last : v.last } : v);
    }
    for (const [k, v] of p.meetings) {
      const cur = into.meetings.get(k);
      into.meetings.set(k, cur ? { count: Math.max(cur.count, v.count), last: cur.last > v.last ? cur.last : v.last } : v);
    }
    if (p.first < into.first) into.first = p.first;
    if (p.last > into.last) into.last = p.last;
    into.sources.push(...p.sources);
  };

  // One person, several addresses: the same mailbox name at one organisation
  // (umair.wasim@tmcltd.com and umair.wasim@tmcltd.ai).
  const byMailbox = new Map<string, PersonDraft>();
  for (const [email, p] of byEmail) {
    const d = domainOf(email);
    const id = GENERIC_DOMAINS.has(d) ? email : `${email.split('@')[0]}@${orgLabel(d)}`;
    const into = byMailbox.get(id);
    if (into) mergeInto(into, p);
    else byMailbox.set(id, p);
  }

  // One person because the user said so: the addresses he confirmed are one.
  for (const group of ctx.confirmedSame ?? []) {
    const emails = new Set(group.filter((x) => x.startsWith('email:')).map((x) => x.slice(6)));
    const keys = [...byMailbox.entries()].filter(([, d]) => [...d.emails.keys()].some((e) => emails.has(e))).map(([k]) => k);
    for (const k of keys.slice(1)) {
      mergeInto(byMailbox.get(keys[0])!, byMailbox.get(k)!);
      byMailbox.delete(k);
    }
  }

  // Name each person: the name they are most often written with; a one-word
  // name gives way to a fuller one read from the address.
  const orgsOf = (p: PersonDraft) =>
    new Set([...p.emails.keys()].map(domainOf).filter((d) => !GENERIC_DOMAINS.has(d)).map(orgLabel));
  for (const p of byMailbox.values()) {
    const emails = [...p.emails.entries()].sort((a, b) => b[1] - a[1]).map(([e]) => e);
    const seen = new Map<string, number>();
    for (const e of emails) for (const [n, c] of seenNames.get(e) ?? []) bump(seen, fixNameOrder(n), c);
    const fromAddress = emails.map(nameFromEmail).sort((a, b) => tokens(b).length - tokens(a).length)[0] ?? '';
    let name = top(seen) ?? emails.map((e) => ctx.knownNames?.get(e)).find(Boolean) ?? fromAddress;
    if (tokens(name).length < 2 && tokens(fromAddress).length >= 2) name = fromAddress;
    let title = noteTitle(fixNameOrder(name)) || emails[0];
    if (titleKey(title) === ownKey) continue; // the user's own other address
    // Same name: one person only on evidence, which is the same mailbox name or the same
    // organisation. A matching name alone (a work address and a personal one, say) is not
    // evidence: they stay two notes that point at each other until the user says they are one
    // (docs/Wiki-Knowledge.md §0.7 standard 2).
    const into = byName.get(titleKey(title));
    if (into) {
      const a = orgsOf(into);
      const b = orgsOf(p);
      const locals = new Set([...into.emails.keys()].map((e) => e.split('@')[0]));
      const sameMailbox = emails.some((e) => locals.has(e.split('@')[0]));
      if (sameMailbox || [...a].some((o) => b.has(o))) {
        mergeInto(into, p);
        continue;
      }
      let second = noteTitle(`${title} (${domainOf(emails[0])})`);
      if (byName.has(titleKey(second))) second = noteTitle(`${title} (${emails[0]})`);
      title = second;
      p.possiblySame.add(into.title);
      into.possiblySame.add(title);
    }
    p.title = title;
    byName.set(titleKey(title), p);
  }

  // Chat gives a name and no address. Join it to the person with that name;
  // failing that, to the only person whose name contains it (two words or more).
  for (const [key, c] of chatPeople) {
    const spaceTotal = [...c.spaces.values()].reduce((n, s) => n + s.count, 0);
    const qualifies = c.direct > 0 || spaceTotal >= 2;
    let p = byName.get(key);
    if (!p) {
      const mine = tokens(c.name);
      if (mine.length >= 2) {
        const close = [...byName.values()].filter((x) => {
          const theirs = tokens(x.title);
          return mine.every((t) => theirs.includes(t)) || theirs.every((t) => mine.includes(t));
        });
        if (close.length === 1) p = close[0];
      }
    }
    if (!p && !qualifies) continue;
    if (!p) {
      p = newDraft(c.items[0].at);
      p.title = c.name;
      byName.set(key, p);
    }
    for (const it of c.items) touch(p, it);
    p.reasons.add('chat');
    p.directChats += c.direct;
    p.spaceMessages += spaceTotal;
    for (const [k, v] of c.spaces) p.groups.set(k, v);
    chatTitle.set(key, p.title);
  }
  const people = [...byName.values()].filter((p) => p.reasons.size > 0);
  const personTitleByEmail = new Map<string, string>();
  for (const p of people) for (const e of p.emails.keys()) personTitleByEmail.set(e, p.title);
  const personTitleByKey = new Map([...people.map((p) => [titleKey(p.title), p.title] as [string, string]), ...chatTitle]);

  // ── Notes ────────────────────────────────────────────────────────────
  const notes: BuiltNote[] = [];
  // Newest first; two on the same moment by name, so a build gives the same note every time.
  const recent = <T extends { last: Date }>(m: Map<string, T>) =>
    [...m.entries()].sort((a, b) => b[1].last.getTime() - a[1].last.getTime() || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const more = (total: number) => (total > LIST_LIMIT ? [`- …and ${total - LIST_LIMIT} more`] : []);

  // Companies: the organisations behind the addresses of the people kept.
  // `tmcltd.com` and `tmcltd.ai` are one company, titled by its most used domain.
  const orgDomains = new Map<string, Map<string, number>>();
  for (const p of people) {
    for (const [e, n] of p.emails) {
      const d = domainOf(e);
      if (GENERIC_DOMAINS.has(d)) continue;
      if (!orgDomains.has(orgLabel(d))) orgDomains.set(orgLabel(d), new Map());
      bump(orgDomains.get(orgLabel(d))!, d, n);
    }
  }
  const companyOf = (p: PersonDraft): string | null => {
    const work = [...p.emails.entries()].filter(([e]) => !GENERIC_DOMAINS.has(domainOf(e))).sort((a, b) => b[1] - a[1])[0];
    return work ? top(orgDomains.get(orgLabel(domainOf(work[0])))!)! : null;
  };
  // A company is titled by its real name when it is known, else by its domain (which stays an alias).
  const namedTitle = (domain: string): string => {
    const all = [...(orgDomains.get(orgLabel(domain))?.keys() ?? [domain])].sort();
    const named = [domain, ...all].map((d) => ctx.companyNames?.get(d)).find(Boolean);
    return named ? noteTitle(named) || domain : domain;
  };
  const companies = new Map<string, Set<string>>();
  // A company's trail is its people's: every email, meeting and chat the user had with them.
  const companySources = new Map<string, Array<{ id: string; at: Date }>>();
  for (const p of people) {
    const d = companyOf(p);
    if (!d) continue;
    if (!companies.has(d)) companies.set(d, new Set());
    companies.get(d)!.add(p.title);
    companySources.set(d, [...(companySources.get(d) ?? []), ...p.sources]);
  }
  // One name, one company: a name read for several (people writing from a sister company's domain)
  // goes to the company with the most people; the others keep their domain.
  const claimed = new Map<string, string>();
  for (const [domain, members] of [...companies.entries()].sort((a, b) => b[1].size - a[1].size || (a[0] < b[0] ? -1 : 1))) {
    const t = namedTitle(domain);
    if (t !== domain && !claimed.has(titleKey(t))) claimed.set(titleKey(t), domain);
  }
  const companyTitle = (domain: string): string => {
    const t = namedTitle(domain);
    return t !== domain && claimed.get(titleKey(t)) === domain ? t : domain;
  };
  // Integration rows set as companies (§0.32): matched by web domain, never by name.
  const companyRecordsFor = (domains: string[]): PersonRecord[] =>
    recordsFor(domains, ctx.companyRecords);
  const recordSections = (recs: PersonRecord[]): string[] => recs.flatMap((r) =>
    ['', `## From ${r.integration}`, ...recordFacts(r).map(([k, v]) => `- **${k}:** ${factValue(v, ctx.linkable)}`)]);
  const recordProps = (recs: PersonRecord[]) =>
    recs.length ? recs.map((r) => ({ integration: r.integration, title: r.title, ...Object.fromEntries(recordFacts(r)) })) : null;
  const recordCites = (recs: PersonRecord[]) => recs.map((r) => r.sourceId).filter((x): x is string => Boolean(x));
  const companyDomainsCovered = new Set<string>();
  for (const [domain, members] of companies) {
    const names = [...members].sort((a, b) => a.localeCompare(b));
    const domains = [...orgDomains.get(orgLabel(domain))!.keys()].sort();
    domains.forEach((d) => companyDomainsCovered.add(d));
    const recs = companyRecordsFor(domains);
    notes.push({
      type: 'company',
      title: companyTitle(domain),
      ...(companyTitle(domain) !== domain ? { aliases: [domain] } : {}),
      body: [`Organisation behind the address ${domains.length === 1 ? 'domain' : 'domains'} ${domains.map((d) => `\`${d}\``).join(', ')}.`, '', '## People', ...names.map((n) => `- ${wikiLink(n)}`), ...recordSections(recs)].join('\n'),
      // `name: null` removes a name the note held before (a name no longer read, or given to another company).
      properties: { domains, people: names.length, name: companyTitle(domain) !== domain ? companyTitle(domain) : null, records: recordProps(recs) },
      ids: domains.map((d) => `domain:${d}`),
      sourceIds: [...citedSources(companySources.get(domain) ?? []), ...recordCites(recs)],
    });
  }
  // A company known only from an integration: a note of its own, by its domain.
  const companyTitlesUsed = new Set(notes.filter((n) => n.type === 'company').map((n) => titleKey(n.title)));
  for (const domain of [...(ctx.companyRecords?.keys() ?? [])].sort()) {
    if (companyDomainsCovered.has(domain)) continue;
    const recs = companyRecordsFor([domain]);
    const name = recs.map((r) => noteTitle(r.title)).find(Boolean) || domain;
    const title = companyTitlesUsed.has(titleKey(name)) ? domain : name;
    companyTitlesUsed.add(titleKey(title));
    notes.push({
      type: 'company',
      title,
      ...(title !== domain ? { aliases: [domain] } : {}),
      body: [`Organisation behind the domain \`${domain}\`.`, ...recordSections(recs)].join('\n'),
      properties: { domains: [domain], people: 0, name: title !== domain ? title : null, records: recordProps(recs), knownFrom: ['integration'] },
      ids: [`domain:${domain}`],
      sourceIds: recordCites(recs),
    });
  }

  // A person known only from an integration record (founder 25 Nov: "Rafay should be there") gets a People
  // note of their own, by the record's address (§0.29): a record that names someone and carries an email IS a
  // person. Other records (no address, or no name) stay sources only.
  const usedTitles = new Set([...notes.map((n) => titleKey(n.title)), ...people.map((p) => titleKey(p.title))]);
  // The user's own directory record gets his People note too (1 Dec: "nothing should be missed from wiki");
  // his own mail never makes him a contact, so the record is the only thing that builds it.
  const recordPeople = recordOnlyPeople(people.flatMap((p) => [...p.emails.keys()]), ctx.records, usedTitles);
  const linkable = new Map(ctx.linkable ?? []);
  for (const rp of recordPeople) for (const r of rp.records) if (r.title) linkable.set(r.title.toLowerCase(), rp.title);
  for (const rp of recordPeople) linkable.set(rp.title.toLowerCase(), rp.title);
  for (const rp of recordPeople) {
    const recordPhone = rp.records.map((r) => Object.entries(r.fields).find(([k]) => /phone|mobile/i.test(k))?.[1]).find(Boolean) ?? null;
    const phone = ctx.knownPhones?.get(rp.email) ?? recordPhone;
    const lines = [`**Email:** ${rp.email}`];
    if (phone) lines.push(`**Phone:** ${phone}`);
    for (const r of rp.records) {
      lines.push('', `## From ${r.integration}`);
      for (const [k, v] of recordFacts(r)) lines.push(`- **${k}:** ${factValue(v, linkable)}`);
    }
    notes.push({
      type: 'person',
      title: rp.title,
      body: lines.join('\n'),
      properties: {
        emails: [rp.email], phone, company: null, firstSeen: null, lastSeen: null,
        emailThreads: 0, meetings: 0, chatMessages: 0, knownFrom: ['integration'],
        records: rp.records.map((r) => ({ integration: r.integration, title: r.title, ...Object.fromEntries(recordFacts(r)) })),
      },
      ids: [`email:${rp.email}`],
      sourceIds: rp.records.map((r) => r.sourceId).filter((x): x is string => Boolean(x)),
    });
  }
  // A person row with no address (1 Dec): its own note, identified by the row's source, never matched on a name.
  for (const n of unaddressedPeople(ctx.unaddressed, usedTitles, new Set(recordPeople.map((rp) => titleKey(rp.title))))) {
    const r = n.record;
    const recordPhone = Object.entries(r.fields).find(([k]) => /phone|mobile/i.test(k))?.[1] ?? null;
    const lines: string[] = [];
    if (recordPhone) lines.push(`**Phone:** ${recordPhone}`);
    lines.push(`**Email:** not given by ${r.integration}`);
    lines.push('', `## From ${r.integration}`);
    for (const [k, v] of recordFacts(r)) lines.push(`- **${k}:** ${factValue(v, linkable)}`);
    notes.push({
      type: 'person',
      title: n.title,
      body: lines.join('\n'),
      properties: {
        emails: [], phone: recordPhone, company: null, firstSeen: null, lastSeen: null,
        emailThreads: 0, meetings: 0, chatMessages: 0, knownFrom: ['integration'],
        records: [{ integration: r.integration, title: r.title, ...Object.fromEntries(recordFacts(r)) }],
      },
      ids: [`record:${r.sourceId}`],
      sourceIds: [r.sourceId!],
    });
  }

  for (const p of people) {
    const emails = [...p.emails.entries()].sort((a, b) => b[1] - a[1]).map(([e]) => e);
    const fromRecords = recordsFor(emails, ctx.records);
    const recordPhone = fromRecords.map((r) => Object.entries(r.fields).find(([k]) => /phone|mobile/i.test(k))?.[1]).find(Boolean);
    const phone = emails.map((e) => ctx.knownPhones?.get(e)).find(Boolean) ?? recordPhone ?? null;
    const company = companyOf(p);
    const lines: string[] = [];
    if (company) lines.push(`**Company:** ${wikiLink(companyTitle(company))}`);
    if (emails.length) lines.push(`**Email:** ${emails.join(', ')}`);
    if (phone) lines.push(`**Phone:** ${phone}`);
    lines.push(`**Last contact:** ${day(p.last)}`);
    if (p.possiblySame.size) lines.push(`**Possibly the same person:** ${[...p.possiblySame].sort().map((t) => wikiLink(t)).join(', ')}`);
    if (p.meetings.size) {
      lines.push('', '## Meetings');
      for (const [k, v] of recent(p.meetings).slice(0, LIST_LIMIT)) {
        lines.push(`- ${wikiLink(meetings.get(k)!.title)} — ${v.count === 1 ? 'once' : `${v.count} times`}, latest ${day(v.last)}`);
      }
      lines.push(...more(p.meetings.size));
    }
    if (p.threads.size) {
      lines.push('', '## Email conversations');
      for (const [, v] of recent(p.threads).slice(0, LIST_LIMIT)) {
        lines.push(`- ${day(v.last)} — ${v.subject} (${v.count} ${v.count === 1 ? 'message' : 'messages'})`);
      }
      lines.push(...more(p.threads.size));
    }
    if (p.groups.size || p.directChats) {
      lines.push('', '## Chat');
      if (p.directChats) lines.push(`- Direct chat — ${p.directChats} ${p.directChats === 1 ? 'message' : 'messages'}`);
      for (const [k, v] of recent(p.groups).slice(0, LIST_LIMIT)) {
        lines.push(`- ${wikiLink(groups.get(k)!.title)} — ${v.count} ${v.count === 1 ? 'message' : 'messages'}, last ${day(v.last)}`);
      }
    }
    for (const r of fromRecords) {
      lines.push('', `## From ${r.integration}`);
      for (const [k, v] of recordFacts(r)) lines.push(`- **${k}:** ${factValue(v, linkable)}`);
    }
    notes.push({
      type: 'person',
      title: p.title,
      body: lines.join('\n'),
      properties: {
        emails, phone, company,
        firstSeen: day(p.first), lastSeen: day(p.last),
        emailThreads: p.threads.size, meetings: p.meetings.size,
        chatMessages: p.directChats + p.spaceMessages,
        knownFrom: [...p.reasons].sort(),
        // null removes what an earlier build wrote once the record is gone or no longer matches.
        records: fromRecords.length ? fromRecords.map((r) => ({ integration: r.integration, title: r.title, ...Object.fromEntries(recordFacts(r)) })) : null,
      },
      ids: emails.map((e) => `email:${e}`),
      sourceIds: [...citedSources(p.sources), ...fromRecords.map((r) => r.sourceId).filter((x): x is string => Boolean(x))],
    });
  }

  for (const g of groups.values()) {
    const members = [...g.members.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => ({ title: personTitleByKey.get(k), n }))
      .filter((m): m is { title: string; n: number } => Boolean(m.title));
    if (members.length === 0) continue;
    notes.push({
      type: 'group',
      title: g.title,
      body: [`Chat space. ${g.messages} messages stored, last on ${day(g.last)}.`, '', '## People who write here',
        ...members.map((m) => `- ${wikiLink(m.title)} — ${m.n} ${m.n === 1 ? 'message' : 'messages'}`)].join('\n'),
      properties: { space: g.space, messages: g.messages, lastOn: day(g.last) },
      ...(g.space ? { ids: [`space:${g.space}`] } : {}),
      sourceIds: citedSources(g.sources),
    });
  }

  for (const m of new Set(meetings.values())) {
    const dates = [...m.dates].sort((a, b) => a.getTime() - b.getTime());
    const past = dates.filter((d) => d.getTime() <= now);
    const next = dates.find((d) => d.getTime() > now);
    const link = (emailsIn: Iterable<string>) =>
      [...new Set([...emailsIn].map((e) => personTitleByEmail.get(e)).filter((t): t is string => Boolean(t)))].sort((a, b) => a.localeCompare(b));
    const attendees = link(m.attendees);
    const organizers = link(m.organizers);
    const lines = [
      dates.length === 1 ? `Held on ${day(dates[0])}.` : `Recurring: ${dates.length} occurrences from ${day(dates[0])} to ${day(dates[dates.length - 1])}.`,
    ];
    if (past.length) lines.push(`**Last held:** ${day(past[past.length - 1])}`);
    if (next) lines.push(`**Next:** ${day(next)}`);
    if (organizers.length) lines.push(`**Organizer:** ${organizers.map((t) => wikiLink(t)).join(', ')}`);
    if (m.link) lines.push(`**Link:** ${m.link}`);
    if (m.big) lines.push(`A large meeting (more than ${BIG_MEETING} invited); attendees are not listed.`);
    if (attendees.length) lines.push('', '## Attendees', ...attendees.map((t) => `- ${wikiLink(t)}`));
    if (m.description) lines.push('', '## Description', m.description);
    const recorded = [...m.transcripts].sort((a, b) => b.at.getTime() - a.at.getTime() || 0);
    if (recorded.length) {
      lines.push('', '## Meeting notes');
      for (const t of recorded.slice(0, LIST_LIMIT)) {
        lines.push('', `### ${day(t.at)}`);
        if (t.minutes) lines.push(t.minutes.replace(/\[\[|\]\]/g, '').slice(0, 1500));
        if (t.decisions.length) lines.push('', '**Decided:**', ...t.decisions.map((d) => `- ${d.replace(/\[\[|\]\]/g, '')}`));
        if (t.actionItems.length) lines.push('', '**Action items:**', ...t.actionItems.map((a) => `- ${String(a.title).replace(/\[\[|\]\]/g, '')}${a.ownerName ? ` (${a.ownerName})` : ''}${a.state && a.state !== 'proposed' ? ` — ${a.state}` : ' — proposed'}`));
      }
      lines.push(...more(recorded.length));
    }
    notes.push({
      type: 'meeting',
      title: m.title,
      body: lines.join('\n'),
      properties: {
        occurrences: dates.length, firstOn: day(dates[0]), lastOn: day(dates[dates.length - 1]),
        nextOn: next ? day(next) : null, link: m.link, attendees: attendees.length,
        ...(recorded.length ? { recorded: recorded.length } : {}),
      },
      ...(m.series.size ? { ids: [...m.series].sort().map((e) => `event:${e}`) } : {}),
      sourceIds: citedSources(m.sources),
    });
  }

  // Two things of different kinds can share a name; the title must still be one per kind.
  const order = { company: 0, person: 1, group: 2, meeting: 3 } as Record<string, number>;
  return notes.sort((a, b) => order[a.type] - order[b.type] || a.title.localeCompare(b.title));
}

/** The kind of a source, as the feed type the builder reads. */
const FEED_TYPE: Record<string, string> = { email: 'gmail', calendar: 'gcal', chat: 'gchat', transcript: 'meet_transcript' };

/**
 * Load what the Wiki holds for one user: its sources, which outlast the feed
 * queue (a fetched item is pruned after 30 days; its source stays).
 */
export async function loadStoredItems(clientNumber: string, userId: number): Promise<StoredItem[]> {
  const sources = await listSources(clientNumber, userId, ['email', 'calendar', 'chat', 'transcript']);
  return sources.map((s) => ({
    id: s.id,
    sourceType: FEED_TYPE[s.kind],
    at: s.occurredAt ?? new Date(0),
    payload: {
      ...s.details,
      ...(s.kind === 'email' ? { threadId: s.threadKey ?? s.details.threadId, subject: s.title ?? s.details.subject } : {}),
      ...(s.kind === 'transcript' ? { title: s.title ?? s.details.title } : {}),
    },
  }));
}

async function loadContext(clientNumber: string, userId: number): Promise<BuildContext> {
  const user = await (prisma as any).user.findUnique({ where: { id: userId }, select: { name: true, email: true } });
  const known = await (prisma as any).entity.findMany({
    where: { clientNumber, email: { not: null }, OR: [{ scope: 'tenant' }, { ownerUserId: userId }] },
    select: { email: true, name: true, phone: true },
  });
  const knownNames = new Map<string, string>();
  const knownPhones = new Map<string, string>();
  for (const k of known) {
    const email = String(k.email).toLowerCase();
    if (k.name && !String(k.name).includes('@')) knownNames.set(email, k.name);
    if (k.phone) knownPhones.set(email, k.phone);
  }
  // What the user has said is one person stays one person in every build.
  const people = await (prisma as any).wikiPage.findMany({
    where: { clientNumber, userId, pageType: 'person', status: 'active' },
    select: { metadata: true },
  });
  const confirmedSame: string[][] = [];
  for (const p of people) {
    const groups = (p.metadata as any)?.confirmedSame;
    if (Array.isArray(groups)) for (const g of groups) if (Array.isArray(g) && g.length > 1) confirmedSame.push(g.map(String));
  }
  const { loadCompanyNames } = await import('./wikiCompanyNames');
  const companyNames = await loadCompanyNames(clientNumber, userId).catch(() => new Map<string, string>());
  const { records, linkable, companyRecords, unaddressed } = await loadPersonRecords(clientNumber, userId);
  return { userName: user?.name ?? null, userEmail: user?.email ?? null, knownNames, knownPhones, confirmedSame, companyNames, records, linkable, companyRecords, unaddressed };
}

/**
 * Every live integration row of the client (landed as a Wiki source, kind 'record', store 'integration') that
 * carries an email address, by that address. Any integration set up in the wizard qualifies: the match is the
 * exact address, never a name (§0.13.2). Also the names a fact may link to.
 */
export async function loadPersonRecords(clientNumber: string, userId?: number): Promise<{ records: Map<string, PersonRecord[]>; linkable: Map<string, string>; companyRecords: Map<string, PersonRecord[]>; unaddressed: PersonRecord[] }> {
  const rows: Array<{ id: string; title: string | null; details: any }> = await (prisma as any).$queryRawUnsafe(
    `SELECT id, title, details FROM wiki_sources
      WHERE client_number = $1 AND kind = 'record' AND details->>'store' = 'integration'
        AND COALESCE(details->>'stale', 'false') <> 'true'`, clientNumber);
  const records = new Map<string, PersonRecord[]>();
  const companyRecords = new Map<string, PersonRecord[]>();
  const linkable = new Map<string, string>();
  const unaddressed: PersonRecord[] = [];
  const maybePeople: PersonRecord[] = [];
  const personIntegrations = new Set<string>();
  for (const row of rows) {
    const d = row.details ?? {};
    if (!d.fields || typeof d.fields !== 'object') continue;
    const fields: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.fields)) if (typeof v === 'string') fields[k] = v;
    const title = String(row.title ?? '').trim();
    const rec: PersonRecord = { integration: String(d.integration ?? 'Integration'), title, fields, sourceId: row.id };
    const entity = entityOf(d, fields);
    if (entity === 'company') {
      const dom = recordDomain(fields);
      if (dom) companyRecords.set(dom, [...(companyRecords.get(dom) ?? []), rec]);
      continue;
    }
    if (entity === 'none' && !d.entity) { maybePeople.push(rec); continue; }
    if (entity !== 'person') continue; // other kinds are built by wikiIntegrationNotes
    personIntegrations.add(rec.integration);
    const emails = [...new Set(Object.values(fields).flatMap(emailsIn))];
    for (const e of emails) records.set(e, [...(records.get(e) ?? []), rec]);
    if (!emails.length) unaddressed.push(rec);
  }
  // A row with no wizard kind and no address, in an integration whose other rows are people, is a person whose
  // address was left empty (found live 1 Dec: two directory employees). It is never dropped.
  for (const rec of maybePeople) if (personIntegrations.has(rec.integration)) unaddressed.push(rec);
  // A value becomes a link only to a note that exists: a link that cannot resolve would keep the note
  // "unfinished" and rewrite it on every build (found live 25 Nov: 50 notes rewritten each run).
  if (userId !== undefined) {
    const notes = await (prisma as any).wikiPage.findMany({
      where: { clientNumber, userId, pageType: { in: ['business_unit', 'company', 'person'] }, status: 'active', metadata: { path: ['wiki'], equals: 2 } },
      select: { title: true, pageType: true, metadata: true },
    });
    const personByEmail = new Map<string, string>();
    for (const n of notes) {
      if (n.pageType !== 'person') { linkable.set(String(n.title).toLowerCase(), n.title); continue; }
      for (const id of ((n.metadata as any)?.ids ?? []) as string[]) if (typeof id === 'string' && id.startsWith('email:')) personByEmail.set(id.slice(6), n.title);
    }
    // A record's name links to the person note holding the record's address: evidence, not a matching name.
    for (const [email, recs] of records) {
      const t = personByEmail.get(email);
      if (t) for (const r of recs) if (r.title) linkable.set(r.title.toLowerCase(), t);
    }
  }
  return { records, linkable, companyRecords, unaddressed };
}

export interface RebuildResult {
  items: number;
  notes: BuiltNote[];
  written: number;
  created: number;
  /** Notes whose text and properties were already what the build produced. */
  unchanged: number;
  /** Notes the build no longer produces, taken out of the wiki (restorable). */
  retired: number;
  /** Notes found by their identifier and given a new title. */
  renamed: number;
  /** Notes folded into another on evidence (restorable). */
  merged: number;
  byType: Record<string, number>;
  /** The rule notes built with them (null on a dry run). */
  rules?: { rules: number; written: number; unchanged: number; retired: number } | { error: string } | null;
  /** The meaning notes built with them (null on a dry run). */
  meaning?: { read: number; cached: number; failed: number; written: number; retired: number; judged?: { asked: number; same: number; failed: number; left: number } } | { error: string } | null;
  /** Part 11 and 13, each reported on its own (null on a dry run). */
  companies?: { read: number; named: number; failed: number } | { error: string } | null;
  documents?: { notes: number; written: number; retired: number; judged?: { asked: number; same: number; failed: number; left: number } } | { error: string } | null;
  learned?: { rows: number; written: number; retired: number } | { error: string } | null;
  conversations?: { notes: number; written: number; retired: number } | { error: string } | null;
  integrations?: { rows: number; notes: number; written: number; unchanged: number; retired: number; external?: true } | { error: string } | null;
  /** Live integration records no live note cites after this build (should be 0; §0.29b). */
  leftOut?: { count: number; titles: string[] } | { error: string } | null;
  upkeep?: { archived: number; staled: number; freshened: number; restored: number } | { skipped: 'done today' } | { error: string } | null;
  /** A Client Owned Data user: only what was learned from him is built; nothing else is read or written. */
  external?: true;
}

/** A step of the build that must not undo the steps before it: its failure is reported, not thrown. */
async function step<T>(run: () => Promise<T>): Promise<T | { error: string }> {
  try { return await run(); } catch (err: any) { return { error: String(err?.message ?? err).slice(0, 200) }; }
}


/**
 * Build the notes for one user. With `dryRun`, nothing is written. A note
 * that already says what the build produced is left alone, so running this
 * after every feed sync costs one read per user when nothing is new.
 */
export async function rebuildWikiForUser(
  clientNumber: string,
  userId: number,
  opts: { dryRun?: boolean } = {},
): Promise<RebuildResult> {
  // Client Owned Data (founder, 19 Nov): his knowledge is in his own vault. Nothing of his is read or built
  // here except what Nexeo and Suzi learned about how he works, which stays in Nexeo.
  if (await skipsWikiWork(clientNumber, userId)) {
    const learned = opts.dryRun ? null : await step(async () => {
      const { rebuildLearnedForUser } = await import('./wikiLearned');
      const l = await rebuildLearnedForUser(clientNumber, userId);
      return { rows: l.rows, written: l.written, retired: l.retired };
    });
    return { items: 0, notes: [], written: 0, created: 0, unchanged: 0, retired: 0, renamed: 0, merged: 0, byType: {}, rules: null, meaning: null, companies: null, documents: null, upkeep: null, learned, conversations: null, external: true };
  }
  // A company's real name is read before the build that titles it (at most a few new companies per run).
  let companies: RebuildResult['companies'] = null;
  if (!opts.dryRun) {
    companies = await step(async () => {
      const { nameCompanies } = await import('./wikiCompanyNames');
      const c = await nameCompanies(clientNumber, userId, { limit: COMPANY_NAMES_PER_RUN });
      return { read: c.read, named: c.named, failed: c.failed };
    });
  }
  const [items, ctx] = await Promise.all([loadStoredItems(clientNumber, userId), loadContext(clientNumber, userId)]);
  const notes = buildNotes(items, ctx);
  const byType: Record<string, number> = {};
  for (const n of notes) byType[n.type] = (byType[n.type] ?? 0) + 1;
  let written = 0;
  let created = 0;
  let unchanged = 0;
  let retired = 0;
  let renamed = 0;
  let merged = 0;
  if (!opts.dryRun) {
    const existing = await (prisma as any).wikiPage.findMany({
      where: { clientNumber, userId, lastUpdatedBy: BUILDER_ACTOR },
      select: { id: true, pageType: true, title: true, bodyMarkdown: true, metadata: true, status: true, scope: true },
    });
    const stored = new Map<string, any>(existing.map((e: any) => [`${e.pageType}|${e.title}`, e]));
    const cited = await citationsOf(existing.map((e: any) => e.id));
    // Every note this run stands behind, by its id: a note found by its identifier and renamed is
    // still the same note, so the retiring below goes by id, not by title.
    const kept = new Set<string>();
    for (const n of notes) {
      const have = stored.get(`${n.type}|${cleanTitle(n.title)}`);
      // Archived by the daily upkeep and nothing new about it: it stays archived (part 13).
      if (have && prunedAndUnchanged(have, n, cited.get(have.id))) { unchanged += 1; kept.add(have.id); continue; }
      // The whole note, its trail included (review 16 Nov, P1): a new source under the same text is a change.
      if (have && unchangedNote(have, n, cited.get(have.id))) { unchanged += 1; kept.add(have.id); continue; }
      const input = { ...n, clientNumber, userId, actor: BUILDER_ACTOR, exact: true };
      let r;
      try {
        r = await writeNote(input);
      } catch (err) {
        if (!(err instanceof IdentityConflict)) throw err;
        // The build put identifiers of two notes into one thing, which it does only on evidence
        // (the same mailbox at one organisation, or the user's word): fold the notes together.
        const titled = existing.find((e: any) => err.noteIds.includes(e.id) && e.title === cleanTitle(n.title));
        const survivor = titled?.id ?? err.noteIds[0];
        for (const other of err.noteIds) {
          if (other === survivor) continue;
          await mergeNotes({ clientNumber, userId }, survivor, other, BUILDER_ACTOR, 'the build found one thing behind both identifiers');
          kept.add(other);
          merged += 1;
        }
        r = await writeNote(input);
      }
      kept.add(r.id);
      written += 1;
      if (r.created) created += 1;
      if (r.renamedFrom) renamed += 1;
    }
    // A note the build no longer produces (a sender now recognised as a mailbox) is retired, so it
    // does not linger as a second copy. Retired, not deleted: it can be restored.
    for (const have of existing) {
      if (kept.has(have.id) || have.status === 'superseded') continue;
      await retireNote(have.id, BUILDER_ACTOR);
      retired += 1;
    }
  }
  // Rule notes are built with the other notes (Wiki-Knowledge §0.13 part 9). A failure there does
  // not undo the notes above; it is reported with the result.
  let rules: { rules: number; written: number; unchanged: number; retired: number } | { error: string } | null = null;
  if (!opts.dryRun) {
    try {
      const { rebuildRuleNotesForUser } = await import('./wikiRuleNotes');
      rules = await rebuildRuleNotesForUser(clientNumber, userId);
    } catch (err: any) {
      rules = { error: String(err?.message ?? err).slice(0, 200) };
    }
  }
  // Meaning notes (projects, topics, decisions, commitments), read by the model (part 10). Only new or
  // changed conversations cost a call, and at most MEANING_PER_RUN of them per run.
  let meaning: RebuildResult['meaning'] = null;
  if (!opts.dryRun) {
    try {
      const { rebuildMeaningForUser } = await import('./wikiMeaning');
      const m = await rebuildMeaningForUser(clientNumber, userId, { limit: MEANING_PER_RUN });
      meaning = { read: m.read, cached: m.cached, failed: m.failed, written: m.written, retired: m.retired, judged: m.judged };
    } catch (err: any) {
      meaning = { error: String(err?.message ?? err).slice(0, 200) };
    }
  }
  // Documents (attachments) after the meaning notes, so a document links to the projects it came in.
  let documents: RebuildResult['documents'] = null;
  let upkeep: RebuildResult['upkeep'] = null;
  let learned: RebuildResult['learned'] = null;
  let conversations: RebuildResult['conversations'] = null;
  let integrations: RebuildResult['integrations'] = null;
  if (!opts.dryRun) {
    // What Nexeo and Suzi learned from him (owner, 16 Nov: all information is in the Wiki).
    learned = await step(async () => {
      const { rebuildLearnedForUser } = await import('./wikiLearned');
      const l = await rebuildLearnedForUser(clientNumber, userId);
      return { rows: l.rows, written: l.written, retired: l.retired };
    });
    conversations = await step(async () => {
      const { rebuildConversationsForUser } = await import('./wikiConversations');
      const c = await rebuildConversationsForUser(clientNumber, userId);
      return { notes: c.notes, written: c.written, retired: c.retired };
    });
    // Integration rows of every other kind (§0.32): projects, commitments, decisions, documents, topics, meetings.
    integrations = await step(async () => {
      const { rebuildIntegrationNotesForUser } = await import('./wikiIntegrationNotes');
      return rebuildIntegrationNotesForUser(clientNumber, userId);
    });
    documents = await step(async () => {
      const { rebuildDocumentsForUser } = await import('./wikiDocuments');
      const d = await rebuildDocumentsForUser(clientNumber, userId);
      return { notes: d.notes, written: d.written, retired: d.retired, judged: d.judged };
    });
    // The upkeep runs once a day, after the day's first build.
    upkeep = await step(async () => {
      const { runUpkeepForUser, upkeepDoneToday } = await import('./wikiUpkeep');
      if (await upkeepDoneToday(clientNumber, userId)) return { skipped: 'done today' as const };
      const u = await runUpkeepForUser(clientNumber, userId);
      return { archived: u.archived, staled: u.staled, freshened: u.freshened, restored: u.restored };
    });
  }
  // Nothing is missed from the Wiki (1 Dec): every live integration record is in a note after the build.
  const leftOut: RebuildResult['leftOut'] = opts.dryRun ? null : await step(async () => {
    const l = await recordsLeftOut(clientNumber, userId);
    if (l.count > 0) {
      const { default: createLogger } = await import('../../utils/logger');
      createLogger('wikiBuilder').warn('wiki: integration records in no note', { userId, count: l.count, titles: l.titles.slice(0, 10) });
    }
    return l;
  });
  return { items: items.length, notes, written, created, unchanged, retired, renamed, merged, byType, rules, meaning, companies, documents, upkeep, learned, conversations, integrations, leftOut };
}

/**
 * The live integration records of the client that no live note of this user cites (§0.29b, founder 1 Dec:
 * "nothing should be missed from wiki"). Rows the wizard set as 'none' are sources only by his choice and
 * are not counted. Expected 0 after every build; anything else is logged with the hourly build.
 */
export async function recordsLeftOut(clientNumber: string, userId: number): Promise<{ count: number; titles: string[] }> {
  const rows: Array<{ title: string | null }> = await (prisma as any).$queryRawUnsafe(
    `SELECT s.title FROM wiki_sources s
      WHERE s.client_number = $1 AND s.kind = 'record' AND s.details->>'store' = 'integration'
        AND COALESCE(s.details->>'stale', 'false') <> 'true' AND COALESCE(s.details->>'entity', '') <> 'none'
        AND NOT EXISTS (SELECT 1 FROM wiki_note_sources ns JOIN wiki_pages p ON p.id = ns.note_id
                         WHERE ns.source_id = s.id AND p.user_id = $2 AND p.status NOT IN ('superseded', 'deleted'))
      ORDER BY s.title`, clientNumber, userId);
  return { count: rows.length, titles: rows.map((r) => String(r.title ?? '')) };
}

/** Company names read by the model per user per build, at most. */
const COMPANY_NAMES_PER_RUN = 10;

/** Conversations the model reads per user per build, at most (about $0.001 each on Gemini Flash). */
const MEANING_PER_RUN = 60;

/** Build the notes for every active user, one after another. */
export async function rebuildWikiForAllUsers(): Promise<Array<{ userId: number; written: number; created: number; unchanged: number; retired: number; renamed: number; merged: number; rules: RebuildResult['rules']; meaning: RebuildResult['meaning']; companies?: RebuildResult['companies']; documents?: RebuildResult['documents']; upkeep?: RebuildResult['upkeep']; systems?: unknown; error?: string }>> {
  const { forEachActiveUser } = await import('../maintenance/queueArchiveMaintenanceService');
  const { externalUsersForCycle } = await import('./knowledgeModel');
  const external = await externalUsersForCycle('wikiRebuild');
  if (!external) return [];
  const clients = new Set<string>();
  const results = (await forEachActiveUser(async (clientNumber, userId) => {
    if (external.has(userId)) return null; // Client Owned Data: Nexeo runs nothing for him
    clients.add(clientNumber);
    return rebuildWikiForUser(clientNumber, userId);
  })).filter((r) => !external.has(r.userId));
  // The company's own notes (systems, KPIs, business units), once per client.
  const systems = new Map<string, unknown>();
  for (const c of clients) {
    systems.set(c, await step(async () => {
      const { rebuildSystemsForClient } = await import('./wikiSystems');
      return rebuildSystemsForClient(c);
    }));
  }
  return results.map((r) => ({
    companies: r.result?.companies ?? null,
    documents: r.result?.documents ?? null,
    upkeep: r.result?.upkeep ?? null,
    leftOut: r.result?.leftOut ?? null,
    systems: systems.get((r as any).clientNumber) ?? null,
    userId: r.userId,
    written: r.result?.written ?? 0,
    created: r.result?.created ?? 0,
    unchanged: r.result?.unchanged ?? 0,
    retired: r.result?.retired ?? 0,
    renamed: r.result?.renamed ?? 0,
    merged: r.result?.merged ?? 0,
    rules: r.result?.rules ?? null,
    meaning: r.result?.meaning ?? null,
    ...(r.error ? { error: r.error } : {}),
  }));
}
