/**
 * Link T63 places (founder 29 Nov 2026, exploration mode on SMC; places, people and things go to his Nexeo Wiki AS TEXT;
 * both AGREE 29 Nov with Nexeo's three changes). Pinned:
 *  - signed only, for all three ops;
 *  - one Wiki record per place (`record`, details.type `place`, id `place:<place_id>`), upsert by place_id;
 *  - no place_id: Nexeo issues pl_…, and the same idempotency_key gives the same id (a resend makes no second place);
 *  - TEXT ONLY: a data: URL, a long base64 run, an unknown item field or an over-limit field is bad_place, nothing stored;
 *  - kept in Nexeo for a Client Owned Data user (sourceStaysInNexeo), unlike any other record;
 *  - remove is idempotent and removes only his own record;
 *  - through act(): never in suzi_act_log; put and remove audited without the text; list writes no audit line.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const saveSource = vi.fn();
const removeSource = vi.fn();
vi.mock('../src/services/wiki/wikiSources', async (orig) => ({
  ...(await orig<any>()),
  saveSource: (...a: any[]) => saveSource(...a),
  removeSource: (...a: any[]) => removeSource(...a),
}));
const queryRaw = vi.fn();
const actLogCreate = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: { $queryRawUnsafe: (...a: any[]) => queryRaw(...a), suziActLog: { create: (...a: any[]) => actLogCreate(...a), findUnique: vi.fn(), update: vi.fn() } } }));
const auditFn = vi.fn();
vi.mock('../src/services/auditLogService', () => ({ audit: (...a: any[]) => auditFn(...a) }));

import { PLACE_LIMITS, looksBinary, parsePlace, runPlaceOp } from '../src/services/suzi/suziPlaces';
import { sourceId } from '../src/services/wiki/wikiSources';
import { sourceStaysInNexeo } from '../src/services/wiki/knowledgeModel';
import { act } from '../src/services/suzi/suziAct';

const signed = (key = 'k1') => ({ signatureVerified: true, deviceId: 'smc-1', idempotencyKey: key });
const office = { name: 'Head office', kind: 'Office', description: 'Open floor, glass meeting room on the left.', things: [{ name: 'whiteboard', where: 'east wall' }, { name: 'printer' }], people: [{ name: 'Ali', where: 'reception' }], learned_from: 'exploration' };

beforeEach(() => { saveSource.mockReset().mockResolvedValue({ id: 'src_x', created: true, textReplaced: false }); removeSource.mockReset().mockResolvedValue({ removed: true }); queryRaw.mockReset(); actLogCreate.mockReset(); auditFn.mockReset(); });

describe('T63 place.put', () => {
  it('stores one Wiki record of type place, text body, with a Nexeo id', async () => {
    const r: any = await runPlaceOp('TMC-0001', 2, 'place.put', office, signed());
    expect(r).toMatchObject({ ok: true, item: { updated: false } });
    expect(r.item.place_id).toMatch(/^pl_/);
    const s = saveSource.mock.calls[0][0];
    expect(s).toMatchObject({ clientNumber: 'TMC-0001', userId: 2, kind: 'record', externalId: `place:${r.item.place_id}`, title: 'Place: Head office' });
    expect(s.details).toMatchObject({ type: 'place', name: 'Head office', kind: 'office', things: office.things, people: office.people, learned_from: 'exploration' });
    expect(s.body).toContain('Things: whiteboard (east wall); printer');
    expect(s.body).toContain('People: Ali (reception)');
  });
  it('the same idempotency_key gives the same place_id; a given place_id is an upsert', async () => {
    const a: any = await runPlaceOp('TMC-0001', 2, 'place.put', office, signed('same'));
    const b: any = await runPlaceOp('TMC-0001', 2, 'place.put', office, signed('same'));
    expect(a.item.place_id).toBe(b.item.place_id);
    saveSource.mockResolvedValueOnce({ id: 'src_x', created: false, textReplaced: true });
    const c: any = await runPlaceOp('TMC-0001', 2, 'place.put', { ...office, place_id: a.item.place_id, name: 'HQ' }, signed('other'));
    expect(c.item).toEqual({ place_id: a.item.place_id, updated: true });
  });
  it('text only: image or binary data, unknown item fields and over-limit fields are bad_place and nothing is stored', async () => {
    const bad = [
      { ...office, description: 'see data:image/jpeg;base64,/9j/4AAQSkZJRg' },
      { ...office, description: 'A'.repeat(250) },
      { ...office, things: [{ name: 'desk', face: 'x' }] },
      { ...office, people: [{ name: 'Ali', embedding: [0.1, 0.2] }] },
      { ...office, name: 'n'.repeat(PLACE_LIMITS.name + 1) },
      { ...office, description: 'word '.repeat(401) },
      { ...office, things: Array.from({ length: PLACE_LIMITS.items + 1 }, (_, i) => ({ name: `t${i}` })) },
      { ...office, name: '' },
      { ...office, kind: undefined },
      { ...office, place_id: 'not-ours' },
      { ...office, learned_from: 'camera' },
    ];
    for (const a of bad) expect(await runPlaceOp('TMC-0001', 2, 'place.put', a as any, signed())).toMatchObject({ ok: false, error: 'bad_place' });
    expect(saveSource).not.toHaveBeenCalled();
  });
  it('ordinary prose is not mistaken for binary', () => {
    expect(looksBinary('A quiet office with two desks, a window facing the street, and a shelf of files.')).toBe(false);
    expect(() => parsePlace(office, 'k')).not.toThrow();
  });
});

describe('T63 signing, list, remove, Client Owned Data', () => {
  it('unsigned is refused for all three', async () => {
    for (const op of ['place.put', 'place.list', 'place.remove']) {
      expect(await runPlaceOp('TMC-0001', 2, op, { ...office, place_id: 'pl_x' }, { signatureVerified: false })).toMatchObject({ ok: false, error: 'unsigned' });
    }
    expect(saveSource).not.toHaveBeenCalled();
    expect(queryRaw).not.toHaveBeenCalled();
  });
  it('list reads only his place records, newest first, at most 50', async () => {
    queryRaw.mockResolvedValueOnce([{ details: { place_id: 'pl_a', name: 'Home', kind: 'home', description: '', things: [], people: [], learned_from: 'conversation' }, updated_at: new Date('2026-11-29T08:00:00Z') }]);
    const r: any = await runPlaceOp('TMC-0001', 2, 'place.list', {}, signed());
    expect(r.item.places).toEqual([{ place_id: 'pl_a', name: 'Home', kind: 'home', description: '', things: [], people: [], learned_from: 'conversation', updated_at: '2026-11-29T08:00:00.000Z' }]);
    const [sql, cn, uid] = queryRaw.mock.calls[0];
    expect([cn, uid]).toEqual(['TMC-0001', 2]);
    expect(sql).toMatch(/user_id = \$2/);
    expect(sql).toMatch(/details->>'type' = 'place'/);
    expect(sql).toMatch(/ORDER BY updated_at DESC LIMIT 50/);
  });
  it('remove deletes his own record by id and is idempotent', async () => {
    expect(await runPlaceOp('TMC-0001', 2, 'place.remove', { place_id: 'pl_a' }, signed())).toEqual({ ok: true, item: { removed: true } });
    removeSource.mockResolvedValueOnce({ removed: false });
    expect(await runPlaceOp('TMC-0001', 2, 'place.remove', { place_id: 'pl_a' }, signed())).toEqual({ ok: true, item: { removed: true } });
    expect(removeSource.mock.calls[0]).toEqual([{ clientNumber: 'TMC-0001', userId: 2 }, sourceId('TMC-0001', 2, 'record', 'place:pl_a')]);
    expect(await runPlaceOp('TMC-0001', 2, 'place.remove', {}, signed())).toMatchObject({ ok: false, error: 'bad_place' });
  });
  it('a place record stays in Nexeo for a Client Owned Data user; other records still do not', () => {
    expect(sourceStaysInNexeo({ kind: 'record', details: { type: 'place' } })).toBe(true);
    expect(sourceStaysInNexeo({ kind: 'record', details: { type: 'remote_view' } })).toBe(false);
    expect(sourceStaysInNexeo({ kind: 'email', details: { type: 'place' } })).toBe(false);
  });
});

describe('T63 through act()', () => {
  it('never enters suzi_act_log; put audited without the text; list not audited; unsigned is 403, bad_place 400', async () => {
    const r = await act('TMC-0001', 2, { op: 'place.put', args: office, idempotency_key: 'p1', signature_verified: true, device_id: 'smc-1' });
    expect(r.status).toBe(200);
    expect(auditFn).toHaveBeenCalledTimes(1);
    expect(auditFn.mock.calls[0][0]).toMatchObject({ action: 'suzi.act.place.put', subjectType: 'place' });
    expect(JSON.stringify(auditFn.mock.calls[0][0])).not.toContain('whiteboard');
    queryRaw.mockResolvedValueOnce([]);
    expect((await act('TMC-0001', 2, { op: 'place.list', args: {}, idempotency_key: 'l1', signature_verified: true, device_id: 'smc-1' })).status).toBe(200);
    expect(auditFn).toHaveBeenCalledTimes(1);
    expect(await act('TMC-0001', 2, { op: 'place.put', args: office, idempotency_key: 'p2', device_id: 'smc-1' })).toMatchObject({ status: 403, body: { error: 'unsigned' } });
    expect(await act('TMC-0001', 2, { op: 'place.put', args: { ...office, name: '' }, idempotency_key: 'p3', signature_verified: true, device_id: 'smc-1' })).toMatchObject({ status: 400, body: { error: 'bad_place' } });
    expect(actLogCreate).not.toHaveBeenCalled();
  });
});
