/**
 * Functional Charter row 3; link T12, P3. The user's own people for Suzi, with no model:
 *   - in the pack: the 100 most recently in contact;
 *   - GET …/people?q=: anyone else, at most 10, matched on spelling as well as exact words, because the
 *     name often arrives through speech-to-text ("rafy" for "Rafay"). Link T69 (both AGREE 2 Dec): his contacts AND every
 *     People note in his Wiki (the staff directory included), every match, best first; never one silently chosen.
 *
 * Every read is limited to this user's own people. Names, addresses and numbers are never logged.
 */
import prisma from '../../db/prisma';
import { queryTerms } from './suziKnowledge';

export const PACK_PEOPLE = 100;
export const MAX_RESULTS = 10;
const MIN_SIMILARITY = 0.3;
/** One word of the question against one word of the name: "rafy" finds Raffaq, "raza" alone at 0.4 is noise. */
const MIN_WORD_SIMILARITY = 0.5;

export interface SuziPerson { id: string; name: string; email?: string; phone?: string }
/** T69: a name match. `id` and `phone` only for his contacts; `email` whenever known. */
export interface PeopleMatch { id?: string; name: string; email?: string; phone?: string; designation?: string; department?: string; company?: string; source: 'contact' | 'wiki' }
type WikiRow = { title: string; emails: unknown; company: string | null; designation: string | null; department: string | null; unit: string | null; score: number | null; every?: number | null };
type Row = { id: string; name: string; email: string | null; phone: string | null };

/** 60 of the founder's people are named by their address. "numair.mazhar@x" reads, and is heard, as Numair Mazhar. */
export function displayName(name: string): string {
  if (!name.includes('@')) return name;
  return name.split('@')[0].split(/[._-]+/).filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ') || name;
}

const toPerson = (r: Row): SuziPerson => ({
  id: r.id, name: displayName(r.name),
  ...(r.email ? { email: r.email } : {}),
  ...(r.phone ? { phone: r.phone } : {}),
});

const PICK_FACETS = `
  (array_agg(f.facet_value ORDER BY f.verified DESC, f.last_seen_at DESC NULLS LAST) FILTER (WHERE f.facet_type = 'email'))[1] AS email,
  (array_agg(f.facet_value ORDER BY f.verified DESC, f.last_seen_at DESC NULLS LAST) FILTER (WHERE f.facet_type = 'phone'))[1] AS phone`;

/** Automated senders aren't people she'd be asked about. */
const NOT_A_PERSON = `(no-?reply|do-?not-?reply|notifications?@|mailer-daemon)`;

/**
 * D-335 (founder 27 Nov 13:05, on three "Salman Sohail" in the Delegate search: "why are names being repeated?"): one
 * person is shown once. The Wiki holds a record per address, and a colleague often has several (the same name before
 * the @ at tmcltd.com, tmcltd.ai and tmcloud.net). Two records are the same person here when the names match and
 * the part before the @ matches, or when one of them has no address at all. Kept: the record whose address is at the
 * user's own domain, else the first (the best match). Two people who really share a name keep different addresses, so
 * both stay, each with its address.
 */
export function onePerPerson<T extends { id?: string; name: string; email?: string; phone?: string; source?: string }>(people: T[], ownDomain: string): T[] {
  const norm = (n: string) => n.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const local = (e?: string) => String(e ?? '').toLowerCase().split('@')[0];
  const domain = (e?: string) => String(e ?? '').toLowerCase().split('@')[1] ?? '';
  const out: T[] = [];
  for (const p of people) {
    const i = out.findIndex((o) => norm(o.name) === norm(p.name) && (!o.email || !p.email || local(o.email) === local(p.email)));
    if (i < 0) { out.push(p); continue; }
    const kept = out[i];
    const better = (!kept.email && !!p.email) || (!!p.email && !!ownDomain && domain(p.email) === ownDomain && domain(kept.email) !== ownDomain);
    // T69: a contact stays a contact (its id is what assign and rules take) even when a Wiki note has the better address.
    if (better) out[i] = { ...(p.id ? {} : kept), ...p, ...(kept.id && !p.id ? { id: kept.id, source: kept.source } : {}), ...(p.phone || !kept.phone ? {} : { phone: kept.phone }) };
    else if (!kept.phone && p.phone) out[i] = { ...kept, phone: p.phone };
  }
  return out;
}

async function ownDomainOf(userId: number): Promise<string> {
  const r = await prisma.$queryRawUnsafe<Array<{ email: string | null }>>(`SELECT lower(email) AS email FROM users WHERE id = $1`, userId).catch(() => []);
  return String(r[0]?.email ?? '').split('@')[1] ?? '';
}

export async function recentPeople(clientNumber: string, userId: number, limit = PACK_PEOPLE): Promise<SuziPerson[]> {
  const rows = await prisma.$queryRawUnsafe<Row[]>(
    `WITH recent AS (
       SELECT lower(sender_email) AS email, max(created_at) AS at FROM feed_events
        WHERE client_number = $1 AND user_id = $2 AND sender_email IS NOT NULL AND created_at > now() - interval '90 days'
        GROUP BY 1
     )
     SELECT p.id, p.display_name AS name, ${PICK_FACETS}
       FROM persons p
       JOIN person_facets f ON f.person_id = p.id AND f.facet_type IN ('email', 'phone')
       LEFT JOIN recent r ON f.facet_type = 'email' AND lower(f.facet_value) = r.email
      WHERE p.client_number = $1 AND p.user_id = $2
        AND f.facet_value !~* '${NOT_A_PERSON}'
        AND lower(f.facet_value) IS DISTINCT FROM (SELECT lower(email) FROM users WHERE id = $2)
      GROUP BY p.id, p.display_name, p.updated_at
      ORDER BY max(r.at) DESC NULLS LAST, p.updated_at DESC
      LIMIT $3`,
    clientNumber, userId, limit + 40,
  );
  return onePerPerson(rows.map(toPerson), await ownDomainOf(userId)).slice(0, limit);
}

export async function searchPeople(clientNumber: string, userId: number, rawQuery: string): Promise<PeopleMatch[]> {
  const q = rawQuery.trim().slice(0, 200);
  if (!q) return [];
  const terms = queryTerms(q);
  const patterns = terms.map((t) => `%${t}%`);
  const [rows, wiki, ownDomain] = await Promise.all([
    prisma.$queryRawUnsafe<Array<Row & { score: number | null; every?: number | null }>>(
      `SELECT p.id, p.display_name AS name, ${PICK_FACETS},
              (SELECT avg(word_similarity(t, p.display_name)) FROM unnest($5::text[]) t) + similarity(p.display_name, $3) / 2 AS score,
              (SELECT min(word_similarity(t, p.display_name)) FROM unnest($5::text[]) t) AS every
         FROM persons p
         LEFT JOIN person_facets f ON f.person_id = p.id AND f.facet_type IN ('email', 'phone')
        WHERE p.client_number = $1 AND p.user_id = $2
          AND (similarity(p.display_name, $3) >= ${MIN_SIMILARITY}
               OR EXISTS (SELECT 1 FROM unnest($5::text[]) t WHERE word_similarity(t, p.display_name) >= ${MIN_WORD_SIMILARITY})
               OR p.display_name ILIKE ANY($4::text[])
               OR EXISTS (SELECT 1 FROM person_facets e WHERE e.person_id = p.id AND e.facet_type IN ('email', 'phone') AND e.facet_value ILIKE ANY($4::text[])))
        GROUP BY p.id, p.display_name
        ORDER BY score DESC NULLS LAST, p.display_name
        LIMIT ${MAX_RESULTS * 4}`,
      clientNumber, userId, q, patterns, terms,
    ),
    // T69: every live People note in his Wiki, the directory included.
    prisma.$queryRawUnsafe<WikiRow[]>(
      `SELECT w.title, w.metadata->'properties'->'emails' AS emails, w.metadata->'properties'->>'company' AS company,
              w.metadata->'properties'->'records'->0->>'designation' AS designation,
              w.metadata->'properties'->'records'->0->>'departmentName' AS department,
              w.metadata->'properties'->'records'->0->>'businessUnit' AS unit,
              (SELECT avg(word_similarity(t, w.title)) FROM unnest($5::text[]) t) + similarity(w.title, $3) / 2 AS score,
              (SELECT min(word_similarity(t, w.title)) FROM unnest($5::text[]) t) AS every
         FROM wiki_pages w
        WHERE w.client_number = $1 AND w.user_id = $2 AND w.page_type = 'person' AND w.metadata->>'wiki' = '2' AND w.status = 'active'
          AND (similarity(w.title, $3) >= ${MIN_SIMILARITY}
               OR EXISTS (SELECT 1 FROM unnest($5::text[]) t WHERE word_similarity(t, w.title) >= ${MIN_WORD_SIMILARITY})
               OR w.title ILIKE ANY($4::text[])
               OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(w.metadata->'properties'->'emails', '[]'::jsonb)) e WHERE e ILIKE ANY($4::text[])))
        ORDER BY score DESC NULLS LAST, w.title
        LIMIT ${MAX_RESULTS * 4}`,
      clientNumber, userId, q, patterns, terms,
    ).catch(() => [] as WikiRow[]),
    ownDomainOf(userId),
  ]);
  return mergeMatches(rows, wiki, ownDomain).slice(0, MAX_RESULTS);
}

const clean = (v: unknown) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s && s.toLowerCase() !== 'none' ? s : ''; };

/**
 * T69: his contacts and his Wiki's People notes as one list, best match first. A note whose address is a contact's adds
 * its work details to that contact; any other note is a match of its own (`source: "wiki"`, no id, no phone). One person
 * is shown once (D-335), the address at his own company first. Ranked by how well every word of the name matches.
 */
export function mergeMatches(allContacts: Array<Row & { score?: number | null; every?: number | null }>, allWiki: WikiRow[], ownDomain: string): PeopleMatch[] {
  // "Rizwan Ahmed" is Rizwan Ahmed, not every Ahmed: when anyone matches every word of the name, only they are shown.
  const full = (r: { every?: number | null }) => Number(r.every ?? 0) >= MIN_WORD_SIMILARITY;
  const anyFull = allContacts.some(full) || allWiki.some(full);
  const contacts = anyFull ? allContacts.filter(full) : allContacts;
  const wiki = anyFull ? allWiki.filter(full) : allWiki;
  const scored: Array<{ m: PeopleMatch; score: number }> = contacts.map((r) => ({ m: { ...toPerson(r), source: 'contact' as const }, score: Number(r.score ?? 0) }));
  const byEmail = new Map<string, PeopleMatch>();
  for (const { m } of scored) if (m.email) byEmail.set(m.email.toLowerCase(), m);
  const domain = (e: string) => e.split('@')[1] ?? '';
  for (const w of wiki) {
    const emails = (Array.isArray(w.emails) ? w.emails : []).map((e) => String(e).toLowerCase()).filter((e) => e.includes('@'));
    const work = {
      ...(clean(w.designation) ? { designation: clean(w.designation) } : {}),
      ...(clean(w.department) ? { department: clean(w.department) } : {}),
      ...(clean(w.unit) || clean(w.company) ? { company: clean(w.unit) || clean(w.company) } : {}),
    };
    const contact = emails.map((e) => byEmail.get(e)).find(Boolean);
    if (contact) { Object.assign(contact, { ...work, ...contact }); continue; }
    const email = [...emails].sort((a, b) => Number(domain(b) === ownDomain) - Number(domain(a) === ownDomain))[0];
    scored.push({ m: { name: displayName(w.title), ...(email ? { email } : {}), ...work, source: 'wiki' }, score: Number(w.score ?? 0) });
  }
  scored.sort((a, b) => b.score - a.score || a.m.name.localeCompare(b.m.name));
  return onePerPerson(scored.map((x) => x.m), ownDomain);
}

/** One of the user's own people by id (link T21, D1). Anyone else's id is not found. */
export async function personById(clientNumber: string, userId: number, id: string): Promise<SuziPerson | null> {
  if (!id || id.length > 100) return null;
  const rows = await prisma.$queryRawUnsafe<Row[]>(
    `SELECT p.id, p.display_name AS name, ${PICK_FACETS}
       FROM persons p
       LEFT JOIN person_facets f ON f.person_id = p.id AND f.facet_type IN ('email', 'phone')
      WHERE p.id = $3 AND p.client_number = $1 AND p.user_id = $2
      GROUP BY p.id, p.display_name`,
    clientNumber, userId, id,
  );
  return rows[0] ? toPerson(rows[0]) : null;
}
