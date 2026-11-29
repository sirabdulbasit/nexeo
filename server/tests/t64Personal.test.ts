/**
 * Link T64 personal wiki (founder 29 Nov 2026: two wikis, same structure; the personal one private to him, in Nexeo;
 * both AGREE 29 Nov as Nexeo proposed). One pinned test per privacy rule of the agreement (§3) and per contract point:
 *  - signed only, for all five ops;
 *  - every read and write is keyed by HIS client and user (no other user, no admin);
 *  - Nexeo's own jobs cannot read it: only suziPersonal.ts names the table, and only suziAct, dayPack and the gateway
 *    routes import that file (structural: a new reader fails this test);
 *  - text only: images, binary, unknown fields refused (`bad_entry`), nothing written;
 *  - the link is a reference: checked readable by him, never copied; a merged note is followed, a removed one is null;
 *  - one entry per title per folder (`entry_exists`, 409); the same idempotency_key gives the same id, per user;
 *  - never in suzi_act_log; put/remove/forget audited without text; get/list write nothing;
 *  - the pack part stops at 200 entries or about 40 KB and says so; search=both takes turns, at most 5.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

const queryRaw = vi.fn();
const execRaw = vi.fn();
const actLogCreate = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: {
  $queryRawUnsafe: (...a: any[]) => queryRaw(...a), $executeRawUnsafe: (...a: any[]) => execRaw(...a),
  suziActLog: { create: (...a: any[]) => actLogCreate(...a), findUnique: vi.fn(), update: vi.fn() },
} }));
const auditFn = vi.fn();
vi.mock('../src/services/auditLogService', () => ({ audit: (...a: any[]) => auditFn(...a) }));

import { runPersonalOp, packPersonal, searchPersonal, resolveOfficial, issuedId, PERSONAL_LIMITS } from '../src/services/suzi/suziPersonal';
import { act } from '../src/services/suzi/suziAct';
import { mergeSpaces } from '../src/routes/suziGatewayRoutes';

const CN = 'TMC-0001';
const ME = 2;
const signed = (key = 'k1') => ({ signatureVerified: true, deviceId: 'slc-1', idempotencyKey: key });
const cousin = { kind: 'person', folder: 'family', title: 'Arshad', text: 'My cousin. Likes cricket.', facts: { relation: 'cousin', likes: 'cricket' } };
const row = (over: Record<string, unknown> = {}) => ({ id: 'pe_a', kind: 'person', folder: 'family', title: 'Arshad', body_text: 'My cousin.', facts: { relation: 'cousin' }, official: null, updated_at: new Date('2026-11-29T17:00:00Z'), ...over });

/** Every SQL statement this module ran, with its parameters. */
const allCalls = () => [...queryRaw.mock.calls, ...execRaw.mock.calls] as any[][];

beforeEach(() => {
  queryRaw.mockReset().mockResolvedValue([]);
  execRaw.mockReset().mockResolvedValue(1);
  actLogCreate.mockReset();
  auditFn.mockReset();
});

describe('T64 rule: signed only', () => {
  it('all five ops refuse an unsigned request and touch nothing', async () => {
    for (const op of ['personal.put', 'personal.get', 'personal.list', 'personal.remove', 'personal.forget']) {
      expect(await runPersonalOp(CN, ME, op, { ...cousin, entry_id: 'pe_a', all: true }, { signatureVerified: false })).toMatchObject({ ok: false, error: 'unsigned' });
    }
    expect(allCalls()).toEqual([]);
  });
});

describe('T64 rule: text only, nothing written when refused', () => {
  it('images, binary, unknown fields, bad kinds and over-limit values are bad_entry', async () => {
    const bad = [
      { ...cousin, text: 'photo data:image/jpeg;base64,/9j/4AAQSkZJRg' },
      { ...cousin, text: 'A'.repeat(250) },
      { ...cousin, image: 'x' },
      { ...cousin, embedding: [0.1, 0.2] },
      { ...cousin, kind: 'face' },
      { ...cousin, folder: 'work' },
      { ...cousin, title: '' },
      { ...cousin, title: 't'.repeat(PERSONAL_LIMITS.title + 1) },
      { ...cousin, text: 'word '.repeat(801) },
      { ...cousin, facts: Object.fromEntries(Array.from({ length: PERSONAL_LIMITS.facts + 1 }, (_, i) => [`k${i}`, 'v'])) },
      { ...cousin, facts: { photo: { url: 'x' } } },
      { ...cousin, facts: { 'bad key!': 'v' } },
      { ...cousin, official: { page_id: 'p1', person_id: 'x' } },
      { ...cousin, official: { url: 'http://x' } },
      { ...cousin, entry_id: 'not-ours' },
    ];
    for (const a of bad) expect(await runPersonalOp(CN, ME, 'personal.put', a as any, signed())).toMatchObject({ ok: false, error: 'bad_entry' });
    expect(allCalls()).toEqual([]);
  });
});

describe('T64 rule: his alone (every statement keyed by his client and user)', () => {
  it('put, get, list, remove, forget and search all carry his client and user id', async () => {
    await runPersonalOp(CN, ME, 'personal.put', cousin, signed());
    queryRaw.mockResolvedValueOnce([row()]);
    await runPersonalOp(CN, ME, 'personal.get', { entry_id: 'pe_a' }, signed());
    await runPersonalOp(CN, ME, 'personal.list', { folder: 'family', kind: 'person', since: '2026-11-01T00:00:00Z' }, signed());
    await runPersonalOp(CN, ME, 'personal.remove', { entry_id: 'pe_a' }, signed());
    await runPersonalOp(CN, ME, 'personal.forget', { all: true }, signed());
    await searchPersonal(CN, ME, 'cousin cricket');
    await packPersonal(CN, ME);
    const calls = allCalls();
    expect(calls.length).toBeGreaterThanOrEqual(9);
    for (const [sql, ...params] of calls) {
      expect(params, String(sql)).toContain(CN);
      expect(params, String(sql)).toContain(ME);
      if (/wiki_personal_entries/.test(sql)) expect(sql).toMatch(/client_number = \$\d+ AND user_id = \$\d+|\(id, client_number, user_id/);
    }
  });
  it('the same idempotency_key gives the same id for him, and a different id for another user', () => {
    expect(issuedId(CN, ME, 'same')).toBe(issuedId(CN, ME, 'same'));
    expect(issuedId(CN, ME, 'same')).not.toBe(issuedId(CN, 3, 'same'));
    expect(issuedId(CN, ME, 'same')).toMatch(/^pe_[0-9a-f]{32}$/);
  });
  it('an entry_id that is not his is not_found, and nothing is written', async () => {
    expect(await runPersonalOp(CN, ME, 'personal.put', { ...cousin, entry_id: 'pe_someone-else' }, signed())).toMatchObject({ ok: false, error: 'not_found' });
    expect(execRaw).not.toHaveBeenCalled();
  });
  it('forget needs {all: true}', async () => {
    expect(await runPersonalOp(CN, ME, 'personal.forget', {}, signed())).toMatchObject({ ok: false, error: 'bad_entry' });
    execRaw.mockResolvedValueOnce(7);
    expect(await runPersonalOp(CN, ME, 'personal.forget', { all: true }, signed())).toEqual({ ok: true, item: { removed: 7 } });
  });
});

describe('T64 put: one entry per title per folder; updates keep what is not sent', () => {
  it('a new entry is inserted with its text and facts', async () => {
    const r: any = await runPersonalOp(CN, ME, 'personal.put', cousin, signed('k-new'));
    expect(r).toEqual({ ok: true, item: { entry_id: issuedId(CN, ME, 'k-new'), updated: false } });
    const [sql, ...p] = execRaw.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO wiki_personal_entries/);
    expect(p.slice(0, 9)).toEqual([issuedId(CN, ME, 'k-new'), CN, ME, 'person', 'family', 'Arshad', 'arshad', 'My cousin. Likes cricket.', JSON.stringify(cousin.facts)]);
  });
  it('the same title in the same folder under another id is entry_exists, naming the entry', async () => {
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'pe_old' }]);
    const r: any = await runPersonalOp(CN, ME, 'personal.put', { ...cousin, title: 'ARSHAD' }, signed('k2'));
    expect(r).toMatchObject({ ok: false, error: 'entry_exists' });
    expect(r.detail).toContain('pe_old');
    expect(execRaw).not.toHaveBeenCalled();
  });
  it('an update keeps text, facts and link when they are not sent; official:null clears the link', async () => {
    queryRaw.mockResolvedValueOnce([{ id: 'pe_a' }]).mockResolvedValueOnce([]);
    expect(await runPersonalOp(CN, ME, 'personal.put', { entry_id: 'pe_a', kind: 'person', folder: 'family', title: 'Arshad' }, signed())).toEqual({ ok: true, item: { entry_id: 'pe_a', updated: true } });
    let p = execRaw.mock.calls[0].slice(1);
    expect([p[7], p[8], p[9]]).toEqual([null, null, false]); // text kept, facts kept, link untouched
    queryRaw.mockResolvedValueOnce([{ id: 'pe_a' }]).mockResolvedValueOnce([]);
    await runPersonalOp(CN, ME, 'personal.put', { entry_id: 'pe_a', kind: 'person', folder: 'family', title: 'Arshad', official: null }, signed());
    p = execRaw.mock.calls[1].slice(1);
    expect([p[9], p[10]]).toEqual([true, null]);
  });
});

describe('T64 rule: the link is a reference he may read, never a copy', () => {
  it('a page he cannot read is bad_link; the readability check is scoped to his client and shared-or-his', async () => {
    const r = await runPersonalOp(CN, ME, 'personal.put', { ...cousin, official: { page_id: 'pg_colleague_private' } }, signed());
    expect(r).toMatchObject({ ok: false, error: 'bad_link' });
    const [sql, ...p] = queryRaw.mock.calls[0];
    expect(sql).toMatch(/FROM wiki_pages WHERE id = \$1 AND client_number = \$2 AND \(scope = 'tenant' OR \(scope = 'user' AND user_id = \$3\)\)/);
    expect(p).toEqual(['pg_colleague_private', CN, ME]);
    expect(execRaw).not.toHaveBeenCalled();
  });
  it('a readable link is stored as the reference only', async () => {
    queryRaw.mockResolvedValueOnce([{ '?column?': 1 }]);
    await runPersonalOp(CN, ME, 'personal.put', { ...cousin, official: { page_id: 'pg_arshad' } }, signed('k3'));
    const p = execRaw.mock.calls[0];
    expect(p[10]).toBe(JSON.stringify({ page_id: 'pg_arshad' }));
    expect(JSON.stringify(p)).not.toContain('sales manager');
  });
  it('a person link is checked among his own people only', async () => {
    await runPersonalOp(CN, ME, 'personal.put', { ...cousin, official: { person_id: 'cm_p1' } }, signed());
    const [sql, ...p] = queryRaw.mock.calls[0];
    expect(sql).toMatch(/FROM persons WHERE id = \$1 AND client_number = \$2 AND user_id = \$3/);
    expect(p).toEqual(['cm_p1', CN, ME]);
  });
  it('get follows a merged note to its survivor, and reads null once it is gone', async () => {
    queryRaw
      .mockResolvedValueOnce([{ id: 'pg_old', title: 'Arshad', body_markdown: 'x', status: 'superseded', metadata: { mergeRecord: { into: 'pg_new' } } }])
      .mockResolvedValueOnce([{ id: 'pg_new', title: 'Arshad Khan', body_markdown: 'Sales manager, the X deal.', status: 'active', metadata: {} }]);
    expect(await resolveOfficial(CN, ME, { page_id: 'pg_old' })).toEqual({ page_id: 'pg_new', title: 'Arshad Khan', excerpt: 'Sales manager, the X deal.' });
    queryRaw.mockResolvedValueOnce([]);
    expect(await resolveOfficial(CN, ME, { page_id: 'pg_gone' })).toBeNull();
    queryRaw.mockResolvedValueOnce([row({ official: { page_id: 'pg_gone' } })]).mockResolvedValueOnce([]);
    const r: any = await runPersonalOp(CN, ME, 'personal.get', { entry_id: 'pe_a' }, signed());
    expect(r.item.entry.official).toBeNull();
    expect(r.item.entry.title).toBe('Arshad');
  });
});

describe("T64 rule: Nexeo's own jobs cannot read it (structural)", () => {
  const SRC = path.join(__dirname, '..', 'src');
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) =>
    d.isDirectory() ? files(path.join(dir, d.name)) : /\.(ts|js)$/.test(d.name) ? [path.join(dir, d.name)] : []);
  const all = files(SRC).map((f) => ({ f: path.relative(SRC, f).replace(/\\/g, '/'), s: fs.readFileSync(f, 'utf8') }));
  it('only suziPersonal.ts reads or writes the personal table in SQL', () => {
    // The ledger (wikiLedger.ts) lists the name; reading or writing it anywhere else is what this forbids.
    const sql = /(FROM|INTO|UPDATE|JOIN|TABLE)\s+wiki_personal_entries\b/i;
    expect(all.filter((x) => sql.test(x.s)).map((x) => x.f)).toEqual(['services/suzi/suziPersonal.ts']);
  });
  it('only suziAct, dayPack and the gateway routes import suziPersonal', () => {
    const importers = all.filter((x) => /['"][./]*(?:services\/suzi\/)?suziPersonal['"]/.test(x.s)).map((x) => x.f).sort();
    expect(importers).toEqual(['routes/suziGatewayRoutes.ts', 'services/suzi/dayPack.ts', 'services/suzi/suziAct.ts']);
  });
});

describe('T64 through act(): audit without text, never suzi_act_log', () => {
  it('put audited without his words; get and list write nothing; entry_exists is 409; unsigned 403', async () => {
    const r = await act(CN, ME, { op: 'personal.put', args: cousin, idempotency_key: 'a1', signature_verified: true, device_id: 'slc-1' });
    expect(r.status).toBe(200);
    expect(auditFn).toHaveBeenCalledTimes(1);
    expect(auditFn.mock.calls[0][0]).toMatchObject({ action: 'suzi.act.personal.put', subjectType: 'personal_entry' });
    expect(JSON.stringify(auditFn.mock.calls[0][0])).not.toMatch(/cricket|cousin|Arshad/);
    expect((await act(CN, ME, { op: 'personal.list', args: {}, idempotency_key: 'a2', signature_verified: true })).status).toBe(200);
    queryRaw.mockResolvedValueOnce([row()]);
    expect((await act(CN, ME, { op: 'personal.get', args: { entry_id: 'pe_a' }, idempotency_key: 'a3', signature_verified: true })).status).toBe(200);
    expect(auditFn).toHaveBeenCalledTimes(1);
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'pe_old' }]);
    expect((await act(CN, ME, { op: 'personal.put', args: cousin, idempotency_key: 'a4', signature_verified: true })).status).toBe(409);
    expect(await act(CN, ME, { op: 'personal.put', args: cousin, idempotency_key: 'a5' })).toMatchObject({ status: 403, body: { error: 'unsigned' } });
    expect(actLogCreate).not.toHaveBeenCalled();
  });
});

describe('T64 pack and search', () => {
  it('the pack stops at 200 entries and says truncated', async () => {
    queryRaw.mockResolvedValueOnce(Array.from({ length: 201 }, (_, i) => row({ id: `pe_${i}`, title: `t${i}`, body_text: '' })));
    const p = await packPersonal(CN, ME);
    expect(p.personal!.entries).toHaveLength(200);
    expect(p.personal!.truncated).toBe(true);
  });
  it('the pack stops at about 40 KB and says truncated', async () => {
    queryRaw.mockResolvedValueOnce(Array.from({ length: 30 }, (_, i) => row({ id: `pe_${i}`, body_text: 'x '.repeat(1900) })));
    const p = await packPersonal(CN, ME);
    expect(Buffer.byteLength(JSON.stringify(p.personal!.entries))).toBeLessThanOrEqual(PERSONAL_LIMITS.packBytes + 200);
    expect(p.personal!.entries.length).toBeLessThan(30);
    expect(p.personal!.truncated).toBe(true);
  });
  it('an empty personal wiki is an empty list; a failed read leaves the part out', async () => {
    expect(await packPersonal(CN, ME)).toEqual({ personal: { entries: [], truncated: false } });
    queryRaw.mockRejectedValueOnce(new Error('down'));
    expect(await packPersonal(CN, ME)).toEqual({});
  });
  it('search returns his entries with space personal and no url', async () => {
    queryRaw.mockResolvedValueOnce([row({ body_text: 'My cousin. Likes cricket.' })]);
    const [h] = await searchPersonal(CN, ME, 'who likes cricket');
    expect(h).toMatchObject({ page_id: 'pe_a', title: 'Arshad', space: 'personal', url: null });
    expect(h.excerpt).toContain('cricket');
  });
  it('both takes turns, personal first, at most 5', () => {
    expect(mergeSpaces(['p1', 'p2'], ['o1', 'o2', 'o3', 'o4'])).toEqual(['p1', 'o1', 'p2', 'o2', 'o3']);
    expect(mergeSpaces([], ['o1'])).toEqual(['o1']);
  });
});
