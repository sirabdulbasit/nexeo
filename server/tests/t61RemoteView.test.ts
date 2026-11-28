/**
 * Link T61 Remote view (founder 28 Nov 2026; both AGREE; go 29 Nov). Pinned:
 *  - signed only: an unsigned device.state / remote.start / remote.stop is refused (it opens his camera and mic);
 *  - same user only: a device of another user, or of another tenant, is never a target;
 *  - only while the phone is on an enabled, connected dock, and a "docked" older than 150 s counts as not docked;
 *  - a grant lasts 10 minutes, the same grant_id renews it, stop is idempotent;
 *  - remote.check (the gateway's question) goes false once expired, stopped or undocked;
 *  - the pack's devices[] shows his devices with fresh;
 *  - through act(): none of it enters suzi_act_log; a 60 s heartbeat writes no audit line, a dock change does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const actLogCreate = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: { suziActLog: { create: (...a: any[]) => actLogCreate(...a), findUnique: vi.fn(), update: vi.fn() } } }));
const auditFn = vi.fn();
vi.mock('../src/services/auditLogService', () => ({ audit: (...a: any[]) => auditFn(...a) }));
const saveSource = vi.fn();
vi.mock('../src/services/wiki/wikiSources', () => ({ saveSource: (...a: any[]) => saveSource(...a) }));

import { DOCK_FRESH_MS, GRANT_MS, devicesOf, resetRemote, runRemoteOp } from '../src/services/suzi/suziRemote';
import { act } from '../src/services/suzi/suziAct';

const T0 = Date.parse('2026-11-29T00:40:00Z');
const phone = (over: Record<string, unknown> = {}, now = T0) =>
  runRemoteOp('TMC-0001', 2, 'device.state', { dock: { enabled: true, connected: true, docked: true }, os: 'android', ...over }, { signatureVerified: true, deviceId: 'smc-1', now });
const start = (args: Record<string, unknown> = { target_device_id: 'smc-1' }, now = T0, from = 'slc-1') =>
  runRemoteOp('TMC-0001', 2, 'remote.start', args, { signatureVerified: true, deviceId: from, now }) as Promise<any>;

beforeEach(() => { resetRemote(); actLogCreate.mockReset(); auditFn.mockReset(); saveSource.mockReset(); });

describe('T61 grants', () => {
  it('a docked phone of his own gets a 10-minute grant; the session goes to his Wiki', async () => {
    await phone();
    const r = await start();
    expect(r.ok).toBe(true);
    expect(r.item).toMatchObject({ from_device_id: 'slc-1', target_device_id: 'smc-1', expires_at: new Date(T0 + GRANT_MS).toISOString() });
    expect(r.item.grant_id).toMatch(/^rv_/);
    await new Promise((res) => setImmediate(res));
    expect(saveSource.mock.calls[0][0]).toMatchObject({ clientNumber: 'TMC-0001', userId: 2, kind: 'record', externalId: `remote-view:${r.item.grant_id}` });
  });
  it('unsigned is refused for every act that opens or reports', async () => {
    for (const op of ['device.state', 'remote.start', 'remote.stop']) {
      expect(await runRemoteOp('TMC-0001', 2, op, { target_device_id: 'smc-1', grant_id: 'x', dock: {} }, { signatureVerified: false, deviceId: 'slc-1', now: T0 }))
        .toMatchObject({ ok: false, error: 'unsigned' });
    }
  });
  it('same user only: another user\'s or another tenant\'s phone is never a target; nor is the caller itself', async () => {
    await runRemoteOp('TMC-0001', 3, 'device.state', { dock: { enabled: true, connected: true, docked: true } }, { signatureVerified: true, deviceId: 'smc-other', now: T0 });
    await runRemoteOp('TMC-0002', 2, 'device.state', { dock: { enabled: true, connected: true, docked: true } }, { signatureVerified: true, deviceId: 'smc-1', now: T0 });
    expect(await start({ target_device_id: 'smc-other' })).toMatchObject({ ok: false, error: 'not_allowed' });
    expect(await start({ target_device_id: 'smc-1' })).toMatchObject({ ok: false, error: 'not_allowed' }); // TMC-0002's smc-1 is not his
    await phone();
    expect(await start({ target_device_id: 'smc-1' }, T0, 'smc-1')).toMatchObject({ ok: false, error: 'not_allowed' });
  });
  it('only on an enabled, connected dock; a docked older than 150 s is not docked', async () => {
    await phone({ dock: { enabled: true, connected: false, docked: true } });
    expect(await start()).toMatchObject({ ok: false, error: 'not_docked' });
    await phone({ dock: { enabled: false, connected: true, docked: true } });
    expect(await start()).toMatchObject({ ok: false, error: 'not_docked' });
    await phone();
    expect(await start({ target_device_id: 'smc-1' }, T0 + DOCK_FRESH_MS + 1)).toMatchObject({ ok: false, error: 'not_docked' });
  });
  it('the same grant_id renews it; stop is idempotent; check goes false once stopped, expired or undocked', async () => {
    await phone();
    const g = (await start()).item.grant_id;
    await phone({}, T0 + 60_000);
    const renewed = await start({ target_device_id: 'smc-1', grant_id: g }, T0 + 60_000);
    expect(renewed.item).toMatchObject({ grant_id: g, expires_at: new Date(T0 + 60_000 + GRANT_MS).toISOString() });
    const check = (now: number) => runRemoteOp('TMC-0001', 2, 'remote.check', { grant_id: g }, { signatureVerified: false, now }) as Promise<any>;
    expect((await check(T0 + 61_000)).item.live).toBe(true);
    expect((await check(T0 + 60_000 + DOCK_FRESH_MS + 1)).item.live).toBe(false); // no heartbeat: undocked
    await phone({ dock: { enabled: true, connected: true, docked: false } }, T0 + 62_000);
    expect((await check(T0 + 62_500)).item.live).toBe(false); // left the dock
    expect(await runRemoteOp('TMC-0001', 2, 'remote.stop', { grant_id: g }, { signatureVerified: true, deviceId: 'slc-1', now: T0 })).toEqual({ ok: true, item: { stopped: true } });
    expect(await runRemoteOp('TMC-0001', 2, 'remote.stop', { grant_id: g }, { signatureVerified: true, deviceId: 'slc-1', now: T0 })).toEqual({ ok: true, item: { stopped: true } });
    await phone({}, T0 + 63_000);
    expect((await check(T0 + 63_500)).item.live).toBe(false); // stopped stays stopped
    expect((await runRemoteOp('TMC-0002', 2, 'remote.check', { grant_id: g }, { signatureVerified: false, now: T0 })).item).toEqual({ live: false });
  });
  it('the pack shows his own devices with fresh', async () => {
    await phone();
    expect(devicesOf('TMC-0001', 2, T0 + 1000)).toEqual([{ device_id: 'smc-1', os: 'android', dock: { enabled: true, connected: true, docked: true, at: new Date(T0).toISOString(), fresh: true } }]);
    expect(devicesOf('TMC-0001', 2, T0 + DOCK_FRESH_MS + 1)[0].dock.fresh).toBe(false);
    expect(devicesOf('TMC-0001', 3, T0)).toEqual([]);
  });
});

describe('T61 through act()', () => {
  it('never enters suzi_act_log; a heartbeat writes no audit line, a dock change and a start do', async () => {
    const dock = { enabled: true, connected: true, docked: true };
    const r1 = await act('TMC-0001', 2, { op: 'device.state', args: { dock }, idempotency_key: 'h1', signature_verified: true, device_id: 'smc-1' });
    expect(r1.status).toBe(200);
    expect(auditFn).toHaveBeenCalledTimes(1); // first report = a change
    await act('TMC-0001', 2, { op: 'device.state', args: { dock }, idempotency_key: 'h2', signature_verified: true, device_id: 'smc-1' });
    expect(auditFn).toHaveBeenCalledTimes(1); // heartbeat, no change
    const s = await act('TMC-0001', 2, { op: 'remote.start', args: { target_device_id: 'smc-1' }, idempotency_key: 's1', signature_verified: true, device_id: 'slc-1' });
    expect(s.status).toBe(200);
    expect(auditFn).toHaveBeenCalledTimes(2);
    expect(auditFn.mock.calls[1][0]).toMatchObject({ action: 'suzi.act.remote.start', subjectType: 'remote_view' });
    expect(actLogCreate).not.toHaveBeenCalled();
  });
  it('unsigned is 403; not docked is 409', async () => {
    expect(await act('TMC-0001', 2, { op: 'remote.start', args: { target_device_id: 'smc-1' }, idempotency_key: 'u1', device_id: 'slc-1' })).toMatchObject({ status: 403, body: { error: 'unsigned' } });
    await act('TMC-0001', 2, { op: 'device.state', args: { dock: { enabled: true, connected: true, docked: false } }, idempotency_key: 'h3', signature_verified: true, device_id: 'smc-1' });
    expect(await act('TMC-0001', 2, { op: 'remote.start', args: { target_device_id: 'smc-1' }, idempotency_key: 'u2', signature_verified: true, device_id: 'slc-1' })).toMatchObject({ status: 409, body: { error: 'not_docked' } });
  });
});
