/**
 * Link T68 (founder 2 Dec 2026, relayed by Suzi-Mac-Builder 15:45; Nexeo AGREE with this shape): "send an email to
 * infra". A team or role word names a group of people, not a person.
 *
 *   GET …/people?group=<words>[&q=<name>]
 *
 * Which of the company's departments the words mean is JUDGED by the model, from the department names actually in the
 * Employee Directory (Wiki records); no word list in code decides it ("infra" may mean IT, Cloud & IT, Hardware…).
 * The people are then read from the directory: the department's head first, then its members; with `q`, only the
 * people in those departments whose name matches. 0, 1 or several come back; Suzi picks, lists or asks. Nothing is
 * guessed for a send: when the model sees no department that clearly matches, the answer is empty.
 *
 * Names, addresses and the words asked are never logged, only counts.
 */
import prisma from '../../db/prisma';
import createLogger from '../../utils/logger';

const log = createLogger('suzi-group-people');
export const DIRECTORY = 'TMC Employee Directory';
/** At most this many people for a group: enough to pick from by voice or on screen. */
export const MAX_GROUP = 10;
const GROUP_MAX_CHARS = 80;
/** The model's department choice is kept this long per company and words. */
const CHOICE_TTL_MS = 6 * 3_600_000;

export interface Member { sourceId: string; name: string; email: string; designation?: string; department?: string; departmentHead?: string }
export interface GroupPerson { person_id?: string; name: string; email: string; designation?: string; department?: string; reason: string }
export type PickDepartments = (group: string, departments: string[], ctx: { clientNumber: string; userId: number }) => Promise<string[]>;

const clean = (v: unknown): string => String(v ?? '').replace(/\s+/g, ' ').trim();
const firstEmail = (v: unknown): string => String(v ?? '').split(/[;,\s]+/).map((x) => x.trim().toLowerCase()).find((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x)) ?? '';
const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The live directory people of this company (not stale, with a name and an address). */
export async function directoryMembers(clientNumber: string): Promise<Member[]> {
  const rows = await prisma.$queryRawUnsafe<Array<{ id: string; title: string | null; f: any }>>(
    `SELECT id, title, details->'fields' AS f FROM wiki_sources
      WHERE client_number = $1 AND kind = 'record' AND details->>'store' = 'integration' AND details->>'integration' = $2
        AND COALESCE(details->>'stale', 'false') <> 'true' AND COALESCE(details->>'entity', '') <> 'none'`,
    clientNumber, DIRECTORY,
  );
  const out: Member[] = [];
  for (const r of rows) {
    const f = r.f ?? {};
    const name = clean(r.title ?? f.name);
    const email = firstEmail(f.email);
    if (!name || !email) continue;
    const m: Member = { sourceId: r.id, name, email };
    const designation = clean(f.designation); if (designation) m.designation = designation;
    const department = clean(f.departmentName); if (department && department.toLowerCase() !== 'none') m.department = department;
    const head = clean(f.departmentHead); if (head) m.departmentHead = head;
    out.push(m);
  }
  return out;
}

/** The department names, each once, as the directory spells them. */
export function departmentsOf(members: Member[]): string[] {
  return [...new Set(members.map((m) => m.department).filter((d): d is string => !!d))].sort();
}

/** A name asked within the group: every word of it starts a word of the person's name ("ali" finds Ali Haider). */
export function nameMatches(name: string, q: string): boolean {
  const words = norm(name).split(' ');
  const asked = norm(q).split(' ').filter(Boolean);
  return asked.length > 0 && asked.every((a) => words.some((w) => w.startsWith(a)));
}

/**
 * The people of the chosen departments: each department's head first (wherever the head's own record sits), then its
 * members, the closest department first (the model's order), then by name. The user himself is left out. With `q`, only those whose name matches.
 */
export function groupPeople(members: Member[], departments: string[], opts: { q?: string; ownEmail?: string; contactIds?: Map<string, string> } = {}): GroupPerson[] {
  const chosen = new Set(departments);
  const own = String(opts.ownEmail ?? '').toLowerCase();
  const byName = new Map<string, Member>();
  for (const m of members) if (!byName.has(norm(m.name))) byName.set(norm(m.name), m);
  const heads: Array<{ m: Member; of: string }> = [];
  for (const d of departments) {
    const headName = members.find((m) => m.department === d && m.departmentHead)?.departmentHead;
    const h = headName ? byName.get(norm(headName)) : undefined;
    if (h) heads.push({ m: h, of: d });
  }
  // The model's order is kept: the closest department's people come first, then by name.
  const rank = (m: Member) => departments.indexOf(m.department ?? '');
  const inDept = members.filter((m) => m.department && chosen.has(m.department)).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const seen = new Set<string>();
  const out: GroupPerson[] = [];
  const add = (m: Member, reason: string) => {
    if (seen.has(m.email) || m.email === own) return;
    if (opts.q && !nameMatches(m.name, opts.q)) return;
    seen.add(m.email);
    const id = opts.contactIds?.get(m.email);
    out.push({ ...(id ? { person_id: id } : {}), name: m.name, email: m.email, ...(m.designation ? { designation: m.designation } : {}), ...(m.department ? { department: m.department } : {}), reason });
  };
  for (const h of heads) add(h.m, `heads ${h.of}`);
  for (const m of inDept) add(m, `in ${m.department}`);
  return out.slice(0, MAX_GROUP);
}

/** The model's choice: which of these departments the words mean. Only names from the list count. */
const pickWithModel: PickDepartments = async (group, departments, ctx) => {
  const { callLLM } = await import('../llmRouter');
  const r = await callLLM(
    'You map a team or role word from a spoken request (he wants to reach that team, usually by email) to the departments of his company. Answer only JSON {"departments": [names exactly as listed, closest first], "why": "..."}. Pick only departments whose people that word clearly means, closest first, at most 4. A word naming a function of the company itself (its IT, infrastructure, finance, HR, admin) means the team that runs that function for the company, not a team that delivers that subject to clients (for example an SAP or consulting practice named after it), unless the words name that practice. If none clearly matches, answer {"departments": [], "why": "..."}. Never invent a department.',
    `Word(s) the user said: ${JSON.stringify(group)}\n\nDepartments in the company:\n${departments.map((d) => `- ${d}`).join('\n')}`,
    { maxTokens: 300, providers: ['gemini-flash', 'gemini'], userId: ctx.userId, clientNumber: ctx.clientNumber, purpose: 'suzi_group_people', timeoutMs: 12_000 },
  );
  const m = String(r.text ?? '').match(/\{[\s\S]*\}/);
  const j = m ? JSON.parse(m[0]) : {};
  const known = new Set(departments);
  return (Array.isArray(j?.departments) ? j.departments : []).map((d: unknown) => clean(d)).filter((d: string) => known.has(d));
};

const choices = new Map<string, { at: number; departments: string[] }>();

/** GET …/people?group=: the people the words mean, at most MAX_GROUP; [] when no department clearly matches. */
export async function searchGroup(clientNumber: string, userId: number, rawGroup: string, rawQ?: string,
  deps: { pick?: PickDepartments; now?: number } = {}): Promise<GroupPerson[]> {
  const group = clean(rawGroup).slice(0, GROUP_MAX_CHARS);
  if (!group) return [];
  const q = clean(rawQ).slice(0, 200) || undefined;
  const members = await directoryMembers(clientNumber);
  const departments = departmentsOf(members);
  if (!departments.length) return [];
  const now = deps.now ?? Date.now();
  const key = `${clientNumber}|${group.toLowerCase()}|${departments.length}`;
  const cached = choices.get(key);
  let chosen: string[];
  if (cached && now - cached.at < CHOICE_TTL_MS) chosen = cached.departments;
  else {
    const known = new Set(departments);
    chosen = (await (deps.pick ?? pickWithModel)(group, departments, { clientNumber, userId })).filter((d) => known.has(d));
    choices.set(key, { at: now, departments: chosen });
  }
  if (!chosen.length) { log.info('group matched no department', { userId, departments: departments.length }); return []; }
  const [own, contacts] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ email: string | null }>>(`SELECT lower(email) AS email FROM users WHERE id = $1 AND client_number = $2`, userId, clientNumber).catch(() => []),
    prisma.$queryRawUnsafe<Array<{ id: string; email: string }>>(
      `SELECT p.id, lower(f.facet_value) AS email FROM persons p JOIN person_facets f ON f.person_id = p.id AND f.facet_type = 'email'
        WHERE p.client_number = $1 AND p.user_id = $2`, clientNumber, userId,
    ).catch(() => []),
  ]);
  const contactIds = new Map<string, string>();
  for (const c of contacts) if (!contactIds.has(c.email)) contactIds.set(c.email, c.id);
  const people = groupPeople(members, chosen, { q, ownEmail: own[0]?.email ?? '', contactIds });
  log.info('group people served', { userId, departments: chosen.length, results: people.length });
  return people;
}

/** For tests: forget the kept choices. */
export function forgetChoices(): void { choices.clear(); }
