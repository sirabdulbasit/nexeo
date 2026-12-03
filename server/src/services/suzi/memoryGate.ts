/**
 * Link T70 (founder 3 Dec 2026: "this is important how suzi/nexeo store and retrieve data about owner that could be
 * personal and official both", "how you can improve it and also avoid junk"; NLC AGREE 13:25). One gate for what is
 * remembered about the user, for both devices.
 *
 *   memory.offer   {text, said_at?, explicit?} -> {outcome, ...}
 *   memory.resolve {id, keep: "existing" | "offered"} -> {outcome: "kept", ...}
 *
 * Outcomes of an offer:
 *   kept     {shelf, id, state, text}     stored: confirmed, or heard_once (kept, not yet a fact, no reader gets it)
 *   merged   {shelf, id, text}            the same matter as an existing item: that item is updated and confirmed
 *   conflict {shelf, id, existing, offered}  it contradicts an existing item: nothing changes until memory.resolve
 *   known    {where}                      the directory already holds it: nothing stored
 *   rule     {text}                       a standing instruction: NOT stored here; Suzi asks him and uses rule.set
 *                                         (a learned rule only proposes; founder 13 Nov)
 *   request  {text}                       a product request: not memory
 *   dropped  {why}                        a passing remark or a task fact: not memory
 *
 * WHAT kind of thing a remark is, whether it matches or contradicts an existing item, and which shelf it belongs on
 * is JUDGED by one model step; no word list decides. Code checks the judgement: a merge or conflict target must be an
 * item he has, "known" must be a person the directory really holds, a shelf must be one of two.
 *
 * Shelves: official = how he works, a `memory.<slug>` record on his profile note (suziW1). personal = family, friends,
 * home, aims: an entry of the personal wiki (T64), reached only through the function suziAct hands in (only suziAct,
 * dayPack and the gateway routes may import suziPersonal). Both ops need the device's signature, as the personal wiki does.
 *
 * Heard once is not a fact: without `explicit`, an item is `heard_once` until it is offered again or resolved by him;
 * unconfirmed for HEARD_ONCE_DAYS it is removed (checked on each offer). His words are never logged: counts only.
 */
import createLogger from '../../utils/logger';

const log = createLogger('suzi-memory-gate');
export const MEMORY_OPS = ['memory.offer', 'memory.resolve'] as const;
export const HEARD_ONCE_DAYS = 30;
const TEXT_MAX = 500;
const OUTCOMES = ['keep', 'merge', 'conflict', 'known', 'rule', 'request', 'drop'] as const;
const FOLDERS = ['me', 'family', 'home', 'vehicles', 'preferences', 'aims', 'people'] as const;
const KINDS = ['person', 'place', 'thing', 'note'] as const;

type Result = { ok: true; item: unknown } | { ok: false; error: string; detail?: string };
const fail = (error: string, detail?: string): Result => ({ ok: false, error, ...(detail ? { detail } : {}) });
const clean = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

export interface Item { id: string; shelf: 'official' | 'personal'; text: string; state: 'confirmed' | 'heard_once'; updated: string; pending?: string; title?: string; folder?: string; kind?: string; facts?: Record<string, string>; evidence?: number }
export interface Judgement { is?: string; about?: string; same_matter_id?: string | null; details_agree?: boolean | null; outcome: typeof OUTCOMES[number]; shelf?: string; target?: string | null; text?: string; title?: string; slug?: string; folder?: string; kind?: string; person?: string; why?: string }
export type Judge = (offered: string, items: Item[], ctx: { clientNumber: string; userId: number }) => Promise<Judgement>;

export interface Deps {
  /** The personal wiki, handed in by suziAct (T64: this file may not import suziPersonal). */
  personal: (op: string, args: Record<string, unknown>) => Promise<Result>;
  judge?: Judge;
  /** Does the directory hold this person (a People note with work details)? */
  knownPerson?: (name: string) => Promise<boolean>;
  records?: () => Promise<Record<string, any>>;
  writeRecords?: (notes: Array<Record<string, unknown>>) => Promise<Result>;
  now?: Date;
}

const SYSTEM = `You are the gate that decides what a personal assistant remembers about its user. The assistant heard one remark and offers it. Answer only JSON, with the fields in this order:
{"is": "passing"|"task"|"setting"|"request"|"rule"|"colleague_fact"|"fact", "about": "work"|"private_life", "same_matter_id": "<id of an existing item about the same person or matter>"|null, "details_agree": true|false|null, "outcome": "keep"|"merge"|"conflict"|"known"|"rule"|"request"|"drop", "shelf": "official"|"personal", "target": "<same_matter_id, for merge or conflict>"|null, "text": "<the fact as one or two clean English sentences>", "title": "<short name, personal shelf only: for a person, the person's name>", "slug": "<snake_case key, 2-5 words>", "folder": "me"|"family"|"home"|"vehicles"|"preferences"|"aims"|"people", "kind": "person"|"place"|"thing"|"note", "person": "<full name, only for colleague_fact>", "why": "<a few words>"}

Step 1, "is": what kind of remark it is. Decide this from the remark alone, before looking at what is remembered.
- passing: small talk, a command for now ("show me the emails"), something true only today, or what the assistant itself did.
- task: a task, its deadline, its status, or a record of something done or sent.
- setting: how one of the assistant's own settings stands (a feature turned on or off, a permission given, a voice, a wake word). The setting itself is the truth; a copy would go stale.
- request: he wants the product to work differently or to have a feature (buttons, screens, logs, options).
- rule: a standing instruction for how the assistant must behave or act ("always", "never", "before you ...", "when X do Y").
- colleague_fact: only a colleague's role, team or address, as a company staff directory would hold it.
- fact: a lasting fact or preference about him, his people or his life that will still be true and useful next month.
Step 2, the outcome follows from "is": passing -> drop. task -> drop. setting -> drop. request -> request. rule -> rule. colleague_fact -> known (give "person"). These six never merge, even when an existing item looks the same: existing items of those kinds are old mistakes.
Step 3, only for "fact": look for an existing item about the same person or matter. Names are often misheard by speech, so a name spelled a little differently is the same person. Put its id in "same_matter_id".
- none: outcome keep.
- one exists and every detail agrees or the remark only adds detail: outcome merge. "text" is the one fact that keeps everything still true from both.
- one exists and any detail differs (a different company, relation, place, number or spelling of a proper name): "details_agree" false and outcome conflict. Never choose between two different details yourself, and never merge them.
Shelf, from "about": private_life (family, relatives, friends, home, health, vehicles, personal aims and tastes) -> personal. work (how he works and wants work done) -> official. A friend who is also a business contact is private_life. A daughter, son, wife, brother, parent is always personal, folder family.
Never invent a detail. Never use an id that is not in the list.`;

const judgeWithModel: Judge = async (offered, items, ctx) => {
  const { callLLM } = await import('../llmRouter');
  const list = items.length ? items.map((i) => `- id ${i.id} [${i.shelf}${i.folder ? `/${i.folder}` : ''}] ${i.title ? `${i.title}: ` : ''}${i.text.slice(0, 300)}`).join('\n') : '(nothing yet)';
  const r = await callLLM(SYSTEM, `Remark offered:\n${JSON.stringify(offered)}\n\nAlready remembered:\n${list}`,
    { maxTokens: 500, providers: ['gemini-flash', 'gemini'], userId: ctx.userId, clientNumber: ctx.clientNumber, purpose: 'suzi_memory_gate', timeoutMs: 15_000 });
  const m = String(r.text ?? '').match(/\{[\s\S]*\}/);
  if (!m) throw new Error('no judgement');
  return JSON.parse(m[0]) as Judgement;
};

const knownInDirectory = (clientNumber: string, userId: number) => async (name: string): Promise<boolean> => {
  const { searchPeople } = await import('./suziPeople');
  const asked = name.toLowerCase().split(/\s+/).filter(Boolean);
  if (asked.length < 2) return false; // a first name alone names nobody for certain
  const found = await searchPeople(clientNumber, userId, name).catch(() => []);
  return found.some((p) => (p.designation || p.department) && asked.every((w) => p.name.toLowerCase().split(/\s+/).includes(w)));
};

const slugOf = (s: string) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 60);
const titleOf = (s: string) => clean(s).slice(0, 120);

/** Everything he has, both shelves, as the judge and the code see it. */
export async function loadItems(d: Required<Pick<Deps, 'personal' | 'records'>>): Promise<Item[]> {
  const out: Item[] = [];
  const recs = await d.records();
  for (const [k, v] of Object.entries(recs)) {
    if (!k.startsWith('memory.') || typeof v?.value !== 'string') continue;
    out.push({ id: `m:${k.slice(7)}`, shelf: 'official', text: v.value, state: v.state === 'heard_once' ? 'heard_once' : 'confirmed',
      updated: String(v.updated ?? ''), evidence: Number(v.evidence_count) || 0, ...(typeof v.pending === 'string' ? { pending: v.pending } : {}) });
  }
  const p = await d.personal('personal.list', {});
  if (!p.ok) throw new Error(p.error);
  for (const e of ((p.item as any)?.entries ?? []) as any[]) {
    const facts = (e.facts ?? {}) as Record<string, string>;
    out.push({ id: String(e.entry_id), shelf: 'personal', text: String(e.text ?? ''), title: String(e.title ?? ''), folder: e.folder, kind: e.kind, facts,
      state: facts.state === 'heard_once' ? 'heard_once' : 'confirmed', updated: String(e.updated_at ?? ''), ...(facts.pending ? { pending: facts.pending } : {}) });
  }
  return out;
}

export async function runMemoryOp(clientNumber: string, userId: number, op: string, a: Record<string, unknown>,
  gate: { signatureVerified: boolean; deviceId?: string | null }, deps: Deps): Promise<Result> {
  if (!gate.signatureVerified) return fail('unsigned', 'memory.offer and memory.resolve need a request signed with a registered device key (T70)');
  const now = deps.now ?? new Date();
  const nowIso = now.toISOString();
  const records = deps.records ?? (async () => (await import('./suziW1')).profileRecords(clientNumber, userId));
  const writeRecords = deps.writeRecords ?? (async (notes) => (await import('./suziW1')).runW1Op(clientNumber, userId, 'profile.update', { notes }, true,
    { signatureVerified: true, deviceId: gate.deviceId ?? null, from: 'gate' }));
  const personal = deps.personal;

  const official = (it: Item, over: { text?: string; state?: 'confirmed' | 'heard_once'; pending?: string | null; evidence?: number }) => writeRecords([{
    key: `memory.${it.id.slice(2)}`, value: over.text ?? it.text, evidence_count: over.evidence ?? it.evidence ?? 1, updated: nowIso,
    ...((over.state ?? it.state) === 'heard_once' ? { state: 'heard_once' } : {}),
    ...(over.pending === null ? {} : (over.pending ?? it.pending) ? { pending: over.pending ?? it.pending } : {}),
  }]);
  const personalPut = (it: Item, over: { text?: string; state?: 'confirmed' | 'heard_once'; pending?: string | null }) => {
    const facts: Record<string, string> = { ...(it.facts ?? {}) };
    delete facts.state; delete facts.pending;
    if ((over.state ?? it.state) === 'heard_once') facts.state = 'heard_once';
    const pend = over.pending === null ? '' : over.pending ?? it.pending ?? '';
    if (pend) facts.pending = pend.slice(0, 500);
    return personal('personal.put', { entry_id: it.id, kind: it.kind, folder: it.folder, title: it.title, text: over.text ?? it.text, facts });
  };

  let items: Item[];
  try { items = await loadItems({ personal, records }); } catch { return fail('unavailable', 'his memory could not be read; nothing was stored'); }

  if (op === 'memory.resolve') {
    const it = items.find((i) => i.id === a.id);
    if (!it || !it.pending) return fail('not_found', 'no item with that id is waiting for his answer');
    if (a.keep !== 'existing' && a.keep !== 'offered') return fail('bad_resolve', 'keep is "existing" or "offered"');
    const text = a.keep === 'offered' ? it.pending : it.text;
    const w = it.shelf === 'official' ? await official(it, { text, state: 'confirmed', pending: null, evidence: (it.evidence ?? 1) + 1 })
      : await personalPut(it, { text, state: 'confirmed', pending: null });
    if (!w.ok) return w;
    log.info('memory resolved', { userId, shelf: it.shelf, keep: a.keep });
    return { ok: true, item: { outcome: 'kept', shelf: it.shelf, id: it.id, state: 'confirmed', text } };
  }

  if (op !== 'memory.offer') return fail('unknown_op');
  const offered = clean(a.text);
  if (!offered) return fail('bad_offer', 'text is required');
  if (offered.length > TEXT_MAX) return fail('bad_offer', `text is longer than ${TEXT_MAX} characters`);
  const explicit = a.explicit === true;

  // Unconfirmed for 30 days: removed. Checked here so it needs no job of its own.
  const cutoff = now.getTime() - HEARD_ONCE_DAYS * 86_400_000;
  const stale = items.filter((i) => i.state === 'heard_once' && Date.parse(i.updated) < cutoff);
  for (const s of stale) {
    if (s.shelf === 'official') await writeRecords([{ key: `memory.${s.id.slice(2)}`, value: '' }]).catch(() => undefined);
    else await personal('personal.remove', { entry_id: s.id }).catch(() => undefined);
  }
  if (stale.length) items = items.filter((i) => !stale.includes(i));

  let j: Judgement;
  try { j = await (deps.judge ?? judgeWithModel)(offered, items, { clientNumber, userId }); }
  catch { return fail('judge_unavailable', 'the remark could not be judged now; nothing was stored'); }
  let outcome = (OUTCOMES as readonly string[]).includes(String(j?.outcome)) ? j.outcome : 'drop';
  // The kind of remark decides first: only a lasting fact may be kept, merged or set against an existing item.
  const forced = ({ passing: 'drop', task: 'drop', setting: 'drop', request: 'request', rule: 'rule', colleague_fact: 'known' } as Record<string, typeof outcome>)[String(j?.is)];
  if (forced) outcome = forced;
  else if (j?.is === 'fact' && j.details_agree === false && items.some((i) => i.id === j.same_matter_id)) { outcome = 'conflict'; j.target = j.same_matter_id; }
  if (j?.about === 'private_life') j.shelf = 'personal';
  const text = clean(j?.text).slice(0, TEXT_MAX) || offered;
  const target = items.find((i) => i.id === j?.target);
  // The judgement is checked: a target must be one of his items; "known" must be someone the directory holds.
  if ((outcome === 'merge' || outcome === 'conflict') && !target) outcome = 'keep';
  if (outcome === 'known') {
    const name = clean(j?.person);
    const held = name ? await (deps.knownPerson ?? knownInDirectory(clientNumber, userId))(name).catch(() => false) : false;
    if (!held) outcome = 'keep';
  }
  const done = (item: Record<string, unknown>): Result => {
    log.info('memory offered', { userId, outcome: item.outcome, shelf: item.shelf ?? null, explicit, removedStale: stale.length });
    return { ok: true, item };
  };

  if (outcome === 'drop') return done({ outcome: 'dropped', why: 'passing' });
  if (outcome === 'request') return done({ outcome: 'request', text });
  if (outcome === 'rule') return done({ outcome: 'rule', text });
  if (outcome === 'known') return done({ outcome: 'known', where: 'directory' });

  if (outcome === 'conflict' && target) {
    const w = target.shelf === 'official' ? await official(target, { pending: text }) : await personalPut(target, { pending: text });
    if (!w.ok) return w;
    return done({ outcome: 'conflict', shelf: target.shelf, id: target.id, existing: target.text, offered: text });
  }
  if (outcome === 'merge' && target) {
    const w = target.shelf === 'official' ? await official(target, { text, state: 'confirmed', pending: null, evidence: (target.evidence ?? 1) + 1 })
      : await personalPut(target, { text, state: 'confirmed', pending: null });
    if (!w.ok) return w;
    return done({ outcome: 'merged', shelf: target.shelf, id: target.id, text });
  }

  // keep: a new item, on the shelf the judge named.
  const state = explicit ? 'confirmed' as const : 'heard_once' as const;
  if (j?.shelf === 'personal') {
    const folder = (FOLDERS as readonly string[]).includes(String(j.folder)) ? String(j.folder) : 'people';
    const kind = (KINDS as readonly string[]).includes(String(j.kind)) ? String(j.kind) : 'note';
    const title = titleOf(j.title || text.slice(0, 60));
    const same = items.find((i) => i.shelf === 'personal' && i.folder === folder && (i.title ?? '').toLowerCase() === title.toLowerCase());
    if (same) { // the personal wiki keeps one entry per title in a folder: the same title is the same matter
      const w = await personalPut(same, { text, state: 'confirmed', pending: null });
      return w.ok ? done({ outcome: 'merged', shelf: 'personal', id: same.id, text }) : w;
    }
    const w = await personal('personal.put', { kind, folder, title, text, facts: state === 'heard_once' ? { state } : {} });
    if (!w.ok) return w;
    return done({ outcome: 'kept', shelf: 'personal', id: (w.item as any)?.entry_id, state, text });
  }
  let slug = slugOf(j?.slug || text.split(' ').slice(0, 5).join(' ')) || 'note';
  const taken = new Set(items.filter((i) => i.shelf === 'official').map((i) => i.id.slice(2)));
  for (let n = 2; taken.has(slug); n += 1) slug = `${slug.replace(/_\d+$/, '')}_${n}`;
  const w = await writeRecords([{ key: `memory.${slug}`, value: text, evidence_count: 1, updated: nowIso, ...(state === 'heard_once' ? { state } : {}) }]);
  if (!w.ok) return w;
  return done({ outcome: 'kept', shelf: 'official', id: `m:${slug}`, state, text });
}
