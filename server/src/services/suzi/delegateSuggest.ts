/**
 * Link T24 (both AGREE, 6 Nov 2026): who a task could go to, for Suzi to offer. A read, built by code
 * with no model: the user's own delegation rules and his own past delegations. It ends, on his click or
 * spoken choice, in `task.update {update: "assign", person_id}`; nothing here assigns or tells anyone.
 *
 *   rule           the company's delegation table, when its area appears as a whole word or phrase in the
 *                  task's title; and his own per-type routing list (route "delegate"), on the task's type
 *   past_practice  how often HE has delegated to that person: tasks (including a person later replaced) and
 *                  email delegations, counted once each. Never anyone else's, and never called "similar"
 *
 * Everyone is matched to his own contacts by email, so `person_id` is always one `task.update` assign takes.
 * Whoever can't be matched is counted in `skipped`, never returned. Any source that can't be read makes
 * `checked: false`, so an empty list with `checked: true` honestly means nothing on record.
 */
import prisma from '../../db/prisma';
import { displayName } from './suziPeople';

export const MAX_SUGGESTIONS = 3;

export interface Suggestion {
  person_id: string; name: string; email: string; reason: string; source: 'rule' | 'past_practice' | 'advice';
  rule?: { kind: 'area'; area: string } | { kind: 'type'; item_type: string } | { kind: 'email'; rule_id: string };
  count?: number; last_at?: string;
  /** Emails only: past practice counted on this sender's address, or on the sender's company domain. */
  by?: 'sender' | 'domain';
  /** Emails only, source "advice": the id of Nexeo's advice on this email (item.advise). */
  advice_id?: string;
}
export type SuggestAnswer =
  | { ok: true; suggestions: Suggestion[]; skipped: number; checked: boolean }
  | { ok: false; error: 'not_found' | 'bad_state'; detail: string };

type RuleHit = { email: string | null; rule: NonNullable<Suggestion['rule']> };
type Past = { email: string; n: number; first_at: Date; last_at: Date };

const FINISHED = ['CLOSED', 'CANCELLED'];
const norm = (e: string | null | undefined) => String(e ?? '').trim().toLowerCase();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The area as a whole word or phrase of the title, any case. "AP" doesn't match "apple". */
export function areaInTitle(area: string, title: string): boolean {
  const a = area.trim();
  if (a.length < 2) return false;
  const words = a.split(/\s+/).map(escapeRe).join('\\s+');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${words}($|[^\\p{L}\\p{N}])`, 'iu').test(title);
}

const shortDate = (d: Date) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });

export function pastReason(p: Pick<Past, 'n' | 'first_at' | 'last_at'>): string {
  return p.n === 1 ? `You delegated to them once, on ${shortDate(p.last_at)}` : `You've delegated to them ${p.n} times since ${shortDate(p.first_at)}`;
}

export function ruleReason(r: Suggestion['rule']): string {
  if (r!.kind === 'email') return 'Your rule for these emails';
  return r!.kind === 'area' ? `Delegation rule: ${r!.area}` : `Delegation rule for ${r!.item_type} items`;
}

async function ruleHits(clientNumber: string, userId: number, task: { title: string; type: string }): Promise<RuleHit[]> {
  const [matrix, config] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ area: string; owner_email: string | null }>>(
      `SELECT area, owner_email FROM delegation_matrix WHERE client_number = $1 AND is_active = TRUE ORDER BY area`,
      clientNumber,
    ),
    prisma.brainConfig.findFirst({ where: { userId, clientNumber }, select: { delegationRules: true } }),
  ]);
  const hits: RuleHit[] = matrix
    .filter((m) => areaInTitle(m.area, task.title))
    .map((m) => ({ email: m.owner_email, rule: { kind: 'area' as const, area: m.area } }));
  const perType = Array.isArray(config?.delegationRules) ? (config!.delegationRules as any[]) : [];
  for (const r of perType) {
    if (r?.route !== 'delegate' || norm(r?.itemType) !== norm(task.type)) continue;
    hits.push({ email: typeof r.assigneeEmail === 'string' ? r.assigneeEmail : null, rule: { kind: 'type', item_type: String(r.itemType) } });
  }
  return hits;
}

/**
 * His own delegations, one per item and person: the task's current delegate, everyone in its trail (so a
 * person later replaced still counts), and email delegations not already counted through a task.
 */
async function pastPractice(clientNumber: string, userId: number): Promise<Past[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ email: string; n: number; first_at: Date; last_at: Date }>>(
    `WITH items AS (
       SELECT o.id AS item_id, lower(o.delegatee_email) AS email, o.source_feed_event_id AS fe,
              COALESCE((SELECT max(h.created_at) FROM item_status_history h
                         WHERE h.open_item_id = o.id AND h.client_number = $1 AND h.to_status = 'DELEGATED' AND h.outcome = 'accepted'),
                       o.created_at) AS at
         FROM open_items o
        WHERE o.client_number = $1 AND o.user_id = $2 AND o.delegatee_email IS NOT NULL
       UNION ALL
       SELECT o.id, lower(COALESCE(t->>'delegatedToEmail', CASE WHEN t->>'to' LIKE '%@%' THEN t->>'to' END)), o.source_feed_event_id,
              COALESCE(CASE WHEN t->>'delegatedAt' ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (t->>'delegatedAt')::timestamptz END,
                       CASE WHEN t->>'at' ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (t->>'at')::timestamptz END,
                       o.created_at)
         FROM open_items o
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.delegation_trail::jsonb) = 'array' THEN o.delegation_trail::jsonb ELSE '[]'::jsonb END) t
        WHERE o.client_number = $1 AND o.user_id = $2
     ),
     per_item AS (
       SELECT item_id, email, max(fe) AS fe, min(at) AS at FROM items
        WHERE email IS NOT NULL AND email <> '' GROUP BY item_id, email
     ),
     logs AS (
       SELECT lower(l.delegatee_email) AS email, l.created_at AS at FROM delegation_logs l
        WHERE l.client_number = $1 AND l.user_id = $2 AND l.delegatee_email IS NOT NULL AND l.delegatee_email <> ''
          AND NOT EXISTS (SELECT 1 FROM per_item p WHERE p.email = lower(l.delegatee_email) AND p.fe IS NOT NULL AND p.fe = l.entity_id)
     )
     SELECT email, count(*)::int AS n, min(at) AS first_at, max(at) AS last_at
       FROM (SELECT email, at FROM per_item UNION ALL SELECT email, at FROM logs) x
      GROUP BY email`,
    clientNumber, userId,
  );
  return rows.map((r) => ({ email: r.email, n: Number(r.n), first_at: new Date(r.first_at), last_at: new Date(r.last_at) }));
}

/** His own contacts by email. One email on several of his contacts: the verified one, then the most recently seen. */
async function contactsByEmail(clientNumber: string, userId: number, emails: string[]): Promise<Map<string, { id: string; name: string }>> {
  if (!emails.length) return new Map();
  const rows = await prisma.$queryRawUnsafe<Array<{ email: string; id: string; name: string }>>(
    `SELECT DISTINCT ON (lower(f.facet_value)) lower(f.facet_value) AS email, p.id, p.display_name AS name
       FROM person_facets f JOIN persons p ON p.id = f.person_id
      WHERE p.client_number = $1 AND p.user_id = $2 AND f.facet_type = 'email' AND lower(f.facet_value) = ANY($3::text[])
      ORDER BY lower(f.facet_value), f.verified DESC, f.last_seen_at DESC NULLS LAST, p.id`,
    clientNumber, userId, emails,
  );
  return new Map(rows.map((r) => [r.email, { id: r.id, name: displayName(r.name) }]));
}

export async function suggestDelegates(clientNumber: string, userId: number, taskId: string): Promise<SuggestAnswer> {
  const task = taskId && taskId.length <= 100
    ? await prisma.openItem.findFirst({ where: { id: taskId, clientNumber, userId }, select: { title: true, type: true, status: true, delegateeEmail: true } })
    : null;
  if (!task) return { ok: false, error: 'not_found', detail: 'no such task' };
  if (FINISHED.includes(String(task.status ?? '').toUpperCase())) return { ok: false, error: 'bad_state', detail: 'it is finished or cancelled; reopen it first' };

  let checked = true;
  const [rules, past, me] = await Promise.all([
    ruleHits(clientNumber, userId, { title: task.title ?? '', type: task.type ?? '' }).catch(() => { checked = false; return [] as RuleHit[]; }),
    pastPractice(clientNumber, userId).catch(() => { checked = false; return [] as Past[]; }),
    prisma.user.findFirst({ where: { id: userId, clientNumber }, select: { email: true, integrationEmail: true } }).catch(() => null),
  ]);
  const excluded = new Set([norm(me?.email), norm(me?.integrationEmail), norm(task.delegateeEmail)].filter(Boolean));
  const pastBy = new Map(past.map((p) => [p.email, p]));

  // One candidate per email, best first: rules in order, then his own past practice by count, then most recent.
  type Cand = { email: string | null; rule?: Suggestion['rule']; past?: Past };
  const cands: Cand[] = [];
  const seen = new Set<string>();
  for (const r of rules) {
    const e = norm(r.email);
    if (e && (excluded.has(e) || seen.has(e))) continue;
    if (e) seen.add(e);
    cands.push({ email: e || null, rule: r.rule, past: e ? pastBy.get(e) : undefined });
  }
  for (const p of [...past].sort((a, b) => b.n - a.n || b.last_at.getTime() - a.last_at.getTime())) {
    if (excluded.has(p.email) || seen.has(p.email)) continue;
    seen.add(p.email);
    cands.push({ email: p.email, past: p });
  }

  let contacts = new Map<string, { id: string; name: string }>();
  try {
    contacts = await contactsByEmail(clientNumber, userId, cands.map((c) => c.email).filter((e): e is string => !!e));
  } catch {
    return { ok: true, suggestions: [], skipped: 0, checked: false };
  }

  const suggestions: Suggestion[] = [];
  const shown = new Set<string>();
  let skipped = 0;
  // `skipped` counts only those that would have been shown: ranked above the last suggestion returned.
  for (const c of cands) {
    if (suggestions.length >= MAX_SUGGESTIONS) break;
    const person = c.email ? contacts.get(c.email) : undefined;
    if (!person || !c.email) { skipped += 1; continue; }
    if (shown.has(person.id)) continue;
    shown.add(person.id);
    suggestions.push({
      person_id: person.id, name: person.name, email: c.email,
      reason: c.rule ? ruleReason(c.rule) : pastReason(c.past!),
      source: c.rule ? 'rule' : 'past_practice',
      ...(c.rule ? { rule: c.rule } : {}),
      ...(c.past ? { count: c.past.n, last_at: c.past.last_at.toISOString() } : {}),
    });
  }
  return { ok: true, suggestions, skipped, checked };
}

// ─────────────────────────────── emails (T24 extend, Suzi-Builder 30 Nov 18:52) ───────────────────────────────
// The founder pressed Delegate on an invoice email and was shown names that had nothing to do with it: "did you
// analyse these names before showing?". For an email, nobody is offered just for being someone he delegates to
// often. Only, in this order:
//   rule           his own email rule that matches this email (email_delegate), then the company table by subject
//   advice         the person Nexeo's own advice on this very email says to delegate to (item.advise, already made;
//                  nothing is thought about here, no model is called)
//   past_practice  people he gave emails from THIS sender to before: the same address first, then the sender's
//                  company domain (never his own company's domain, which would match everyone)
// It ends, on his choice, in `email.delegate {email_id, person_id}`, with his on-screen confirmation.

const addressIn = (s: string | null | undefined): string => {
  const m = String(s ?? '').toLowerCase().match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
  return m ? m[0] : '';
};

export function senderReason(p: Pick<Past, 'n' | 'first_at' | 'last_at'>, from: string): string {
  return p.n === 1
    ? `You gave an email from ${from} to them once, on ${shortDate(p.last_at)}`
    : `You've given emails from ${from} to them ${p.n} times since ${shortDate(p.first_at)}`;
}

type SenderPast = Past & { same: boolean };

/** His own delegations of emails from this sender (or its company domain): tasks made from an email, and email delegations. */
async function pastBySender(clientNumber: string, userId: number, sender: string, domain: string | null): Promise<SenderPast[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ email: string; n: number; first_at: Date; last_at: Date; same: boolean }>>(
    `WITH items AS (
       SELECT o.id AS item_id, lower(o.delegatee_email) AS email, o.source_feed_event_id AS fe,
              COALESCE(o.metadata->'suziSource'->>'email_id', o.metadata->'derivedFrom'->>'threadId') AS th,
              COALESCE((SELECT max(h.created_at) FROM item_status_history h
                         WHERE h.open_item_id = o.id AND h.client_number = $1 AND h.to_status = 'DELEGATED' AND h.outcome = 'accepted'),
                       o.created_at) AS at
         FROM open_items o
        WHERE o.client_number = $1 AND o.user_id = $2 AND o.delegatee_email IS NOT NULL
       UNION ALL
       SELECT o.id, lower(COALESCE(t->>'delegatedToEmail', CASE WHEN t->>'to' LIKE '%@%' THEN t->>'to' END)), o.source_feed_event_id,
              COALESCE(o.metadata->'suziSource'->>'email_id', o.metadata->'derivedFrom'->>'threadId'),
              COALESCE(CASE WHEN t->>'delegatedAt' ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (t->>'delegatedAt')::timestamptz END,
                       CASE WHEN t->>'at' ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (t->>'at')::timestamptz END,
                       o.created_at)
         FROM open_items o
         CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.delegation_trail::jsonb) = 'array' THEN o.delegation_trail::jsonb ELSE '[]'::jsonb END) t
        WHERE o.client_number = $1 AND o.user_id = $2
     ),
     per_item AS (
       SELECT item_id, email, max(fe) AS fe, max(th) AS th, min(at) AS at FROM items
        WHERE email IS NOT NULL AND email <> '' AND (fe IS NOT NULL OR th IS NOT NULL) GROUP BY item_id, email
     ),
     src AS (
       SELECT p.email, p.at,
              (SELECT lower(substring(f.sender_email from '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+')) FROM feed_events f
                WHERE f.client_number = $1 AND f.user_id = $2
                  AND (f.id = p.fe OR (p.th IS NOT NULL AND (f.id = p.th OR f.raw_payload->>'threadId' = p.th)))
                ORDER BY f.created_at LIMIT 1) AS s
         FROM per_item p
       UNION ALL
       SELECT lower(l.delegatee_email), l.created_at, lower(substring(l.sender_email from '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+'))
         FROM delegation_logs l
        WHERE l.client_number = $1 AND l.user_id = $2 AND l.delegatee_email IS NOT NULL AND l.delegatee_email <> ''
          AND NOT EXISTS (SELECT 1 FROM per_item p WHERE p.email = lower(l.delegatee_email) AND p.fe IS NOT NULL AND p.fe = l.entity_id)
     )
     SELECT email, count(*)::int AS n, min(at) AS first_at, max(at) AS last_at, bool_or(s = $3) AS same
       FROM src
      WHERE s = $3 OR ($4::text IS NOT NULL AND split_part(s, '@', 2) = $4::text)
      GROUP BY email`,
    clientNumber, userId, sender, domain,
  );
  return rows.map((r) => ({ email: r.email, n: Number(r.n), first_at: new Date(r.first_at), last_at: new Date(r.last_at), same: r.same === true }));
}

export interface EmailSuggestDeps {
  mail?: (clientNumber: string, userId: number, id: string) => Promise<{ subject: string; senderEmail: string | null } | null>;
  emailRule?: (clientNumber: string, userId: number, mail: { from: string | null; subject: string }) => Promise<{ id: string; person_id?: string } | null>;
  advice?: (clientNumber: string, userId: number, id: string) => Promise<{ id: string; what: string; suggest?: { op: string; args: Record<string, string> } } | null>;
  person?: (clientNumber: string, userId: number, id: string) => Promise<{ id: string; name: string; email?: string } | null>;
}

export async function suggestDelegatesForEmail(clientNumber: string, userId: number, emailId: string, deps: EmailSuggestDeps = {}): Promise<SuggestAnswer> {
  const id = String(emailId ?? '').trim();
  const mailOf = deps.mail ?? (async (c: string, u: number, i: string) => (await import('./suziEmail')).latestMail(c, u, i));
  const mail = id && id.length <= 100 ? await mailOf(clientNumber, userId, id) : null;
  if (!mail) return { ok: false, error: 'not_found', detail: 'no such email' };

  const me = await prisma.user.findFirst({ where: { id: userId, clientNumber }, select: { email: true, integrationEmail: true } }).catch(() => null);
  const mine = [norm(me?.email), norm(me?.integrationEmail)].filter(Boolean);
  const myDomains = new Set(mine.map((e) => e.split('@')[1]).filter(Boolean));
  const sender = addressIn(mail.senderEmail);
  const senderDomain = sender.split('@')[1] ?? '';
  const domain = senderDomain && !myDomains.has(senderDomain) ? senderDomain : null;
  const excluded = new Set([...mine, sender].filter(Boolean));

  let checked = true;
  const failed = <T>(v: T) => () => { checked = false; return v; };
  const emailRule = deps.emailRule ?? (async (c: string, u: number, m: { from: string | null; subject: string }) => {
    const { suziEmailRules, ruleFor } = await import('./suziEmailRules');
    return ruleFor((await suziEmailRules(c, u)).filter((r) => r.kind === 'email_delegate'), m);
  });
  const adviceOf = deps.advice ?? (async (c: string, u: number, i: string) => (await import('./itemAdvice')).keptAdvice(c, u, 'email', i));
  const [rule, areas, advice, past] = await Promise.all([
    emailRule(clientNumber, userId, { from: mail.senderEmail, subject: mail.subject }).catch(failed(null)),
    ruleHits(clientNumber, userId, { title: mail.subject, type: 'email' }).catch(failed([] as RuleHit[])),
    adviceOf(clientNumber, userId, id).catch(() => null), // no advice made yet is not a failed read
    sender ? pastBySender(clientNumber, userId, sender, domain).catch(failed([] as SenderPast[])) : Promise.resolve([] as SenderPast[]),
  ]);

  // One candidate per person, best first.
  type Cand = { personId?: string; email?: string; rule?: Suggestion['rule']; advice?: { id: string; what: string }; past?: SenderPast };
  const cands: Cand[] = [];
  if (rule?.person_id) cands.push({ personId: rule.person_id, rule: { kind: 'email', rule_id: rule.id } });
  for (const r of areas) cands.push({ email: norm(r.email) || undefined, rule: r.rule });
  const advised = advice?.suggest?.op === 'email.delegate' ? String(advice.suggest.args?.person_id ?? '') : '';
  if (advised) cands.push({ personId: advised, advice: { id: advice!.id, what: advice!.what } });
  for (const p of [...past].sort((a, b) => Number(b.same) - Number(a.same) || b.n - a.n || b.last_at.getTime() - a.last_at.getTime())) cands.push({ email: p.email, past: p });

  const personOf = deps.person ?? (async (c: string, u: number, i: string) => (await import('./suziPeople')).personById(c, u, i));
  let contacts = new Map<string, { id: string; name: string }>();
  const byId = new Map<string, { id: string; name: string; email: string } | null>();
  try {
    contacts = await contactsByEmail(clientNumber, userId, [...new Set(cands.map((c) => c.email).filter((e): e is string => !!e))]);
    for (const pid of new Set(cands.map((c) => c.personId).filter((x): x is string => !!x))) {
      const p = await personOf(clientNumber, userId, pid);
      byId.set(pid, p && p.email ? { id: p.id, name: displayName(p.name), email: norm(p.email) } : null);
    }
  } catch {
    return { ok: true, suggestions: [], skipped: 0, checked: false };
  }

  const suggestions: Suggestion[] = [];
  const shown = new Set<string>();
  let skipped = 0;
  const from = (p: SenderPast) => (p.same ? sender : domain ?? sender);
  for (const c of cands) {
    if (suggestions.length >= MAX_SUGGESTIONS) break;
    const person = c.personId ? byId.get(c.personId) ?? null : c.email ? (contacts.get(c.email) ? { ...contacts.get(c.email)!, email: c.email } : null) : null;
    if (!person) { skipped += 1; continue; }
    if (excluded.has(person.email) || shown.has(person.id)) continue;
    shown.add(person.id);
    suggestions.push({
      person_id: person.id, name: person.name, email: person.email,
      reason: c.rule ? ruleReason(c.rule) : c.advice ? `Nexeo's advice: ${c.advice.what}`.slice(0, 220) : senderReason(c.past!, from(c.past!)),
      source: c.rule ? 'rule' : c.advice ? 'advice' : 'past_practice',
      ...(c.rule ? { rule: c.rule } : {}),
      ...(c.advice ? { advice_id: c.advice.id } : {}),
      ...(c.past ? { count: c.past.n, last_at: c.past.last_at.toISOString(), by: c.past.same ? 'sender' as const : 'domain' as const } : {}),
    });
  }
  return { ok: true, suggestions, skipped, checked };
}
