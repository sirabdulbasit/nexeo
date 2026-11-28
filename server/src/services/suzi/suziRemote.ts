/**
 * Link T61 Remote view (founder 28 Nov 2026: "a surveillance feature in SLC which can operate SMC, open the camera of
 * SMC and show at SLC…"; "the surveillance option will be available when SMC dock enabled, active and actively
 * docked"; both AGREE; go relayed 29 Nov 00:36 "now move toward Surveillance mode"). His own two devices only.
 *
 * Nexeo's part is the PERMISSION and the RECORD. The media never touches Nexeo, and the signaling and dock moves
 * travel on Suzi's gateway, which holds both device sessions.
 *
 *   device.state {dock:{enabled,connected,docked}, os?}  signed. SMC sends it on every change and every 60 s while
 *                                                        docked. Held in memory: a docked older than 150 s = not docked.
 *   remote.start {target_device_id, grant_id?}           signed -> {grant_id, expires_at, from_device_id, target_device_id}.
 *                                                        10 minutes; the same grant_id renews it. not_allowed / not_docked.
 *   remote.stop  {grant_id}                              signed -> {stopped: true}; idempotent.
 *   remote.check {grant_id}                              the gateway asks before relaying a frame -> {live, from, target,
 *                                                        expires_at}. live is false once expired, stopped, or SMC left the dock.
 *
 * Grants and dock states live in memory: a restart drops them, SMC re-sends its state within 60 s and SLC asks again.
 * Each session's start and end go to the audit log and to his Wiki as one record ("when did I look through the phone").
 */
import crypto from 'crypto';

export const REMOTE_OPS = ['device.state', 'remote.start', 'remote.stop', 'remote.check'] as const;
export const DOCK_FRESH_MS = 150_000;
export const GRANT_MS = 10 * 60_000;

type Result = { ok: true; item: unknown } | { ok: false; error: string; detail?: string };
const fail = (error: string, detail?: string): Result => ({ ok: false, error, ...(detail ? { detail } : {}) });
type Gate = { signatureVerified: boolean; deviceId?: string | null; now?: number };

export interface DockState { enabled: boolean; connected: boolean; docked: boolean }
interface DeviceRow { clientNumber: string; userId: number; deviceId: string; os: string | null; dock: DockState; at: number }
interface Grant { id: string; clientNumber: string; userId: number; from: string; target: string; startedAt: number; expiresAt: number; stopped: boolean }

const devices = new Map<string, DeviceRow>(); // key: tenant|user|device
const grants = new Map<string, Grant>();
const devKey = (cn: string, uid: number, d: string) => `${cn}|${uid}|${d}`;

/** For tests. */
export function resetRemote(): void { devices.clear(); grants.clear(); }

const bool = (v: unknown) => v === true;
export const isFreshDocked = (r: DeviceRow | undefined, now: number) =>
  !!r && r.dock.enabled && r.dock.connected && r.dock.docked && now - r.at <= DOCK_FRESH_MS;

/** The pack's devices[]: his own devices that reported a state, newest first. */
export function devicesOf(clientNumber: string, userId: number, now: number = Date.now()):
  Array<{ device_id: string; os: string | null; dock: DockState & { at: string; fresh: boolean } }> {
  return [...devices.values()]
    .filter((r) => r.clientNumber === clientNumber && r.userId === userId)
    .sort((a, b) => b.at - a.at)
    .map((r) => ({ device_id: r.deviceId, os: r.os, dock: { ...r.dock, at: new Date(r.at).toISOString(), fresh: isFreshDocked(r, now) } }));
}

function grantView(g: Grant) {
  return { grant_id: g.id, expires_at: new Date(g.expiresAt).toISOString(), from_device_id: g.from, target_device_id: g.target };
}

async function noteSession(g: Grant, ended: boolean): Promise<void> {
  try {
    const { saveSource } = await import('../wiki/wikiSources');
    const started = new Date(g.startedAt).toISOString();
    await saveSource({
      clientNumber: g.clientNumber, userId: g.userId, kind: 'record', externalId: `remote-view:${g.id}`,
      title: `Remote view: laptop looked through the phone, ${started}`, occurredAt: new Date(g.startedAt), asOf: new Date(),
      body: JSON.stringify({ from_device_id: g.from, target_device_id: g.target, started, ended: ended ? new Date().toISOString() : null }),
      details: { type: 'remote_view', from_device_id: g.from, target_device_id: g.target },
    } as any);
  } catch { /* the audit line still records it */ }
}

export async function runRemoteOp(clientNumber: string, userId: number, op: string, a: Record<string, unknown>, gate: Gate): Promise<Result> {
  const now = gate.now ?? Date.now();
  const me = gate.deviceId ? String(gate.deviceId).slice(0, 60) : '';

  if (op === 'remote.check') { // the gateway's question before relaying; reveals only this user's grant
    const g = grants.get(String(a.grant_id ?? ''));
    if (!g || g.clientNumber !== clientNumber || g.userId !== userId) return { ok: true, item: { live: false } };
    const live = !g.stopped && g.expiresAt > now && isFreshDocked(devices.get(devKey(clientNumber, userId, g.target)), now);
    return { ok: true, item: { live, ...grantView(g) } };
  }

  if (!gate.signatureVerified) return fail('unsigned', 'Remote view needs a request signed with a registered device key (T61)');
  if (!me) return fail('no_device', 'the request carries no device id');

  if (op === 'device.state') {
    const d = (a.dock ?? {}) as Record<string, unknown>;
    const dock: DockState = { enabled: bool(d.enabled), connected: bool(d.connected), docked: bool(d.docked) };
    const os = typeof a.os === 'string' ? a.os.slice(0, 20) : devices.get(devKey(clientNumber, userId, me))?.os ?? null;
    const prev = devices.get(devKey(clientNumber, userId, me));
    devices.set(devKey(clientNumber, userId, me), { clientNumber, userId, deviceId: me, os, dock, at: now });
    const changed = !prev || prev.dock.enabled !== dock.enabled || prev.dock.connected !== dock.connected || prev.dock.docked !== dock.docked;
    return { ok: true, item: { at: new Date(now).toISOString(), fresh: isFreshDocked(devices.get(devKey(clientNumber, userId, me)), now), changed } };
  }

  if (op === 'remote.start') {
    const target = String(a.target_device_id ?? '').slice(0, 60);
    if (!target || target === me) return fail('not_allowed', 'the target is another of his own devices');
    const t = devices.get(devKey(clientNumber, userId, target));
    if (!t) return fail('not_allowed', 'that device is not one of his, or has not reported its state');
    if (!isFreshDocked(t, now)) return fail('not_docked', 'the phone must be on an enabled, connected dock (T61)');
    const renew = grants.get(String(a.grant_id ?? ''));
    if (renew && renew.clientNumber === clientNumber && renew.userId === userId && renew.from === me && renew.target === target
      && !renew.stopped && renew.expiresAt > now) {
      renew.expiresAt = now + GRANT_MS;
      return { ok: true, item: grantView(renew) };
    }
    const g: Grant = { id: `rv_${crypto.randomUUID()}`, clientNumber, userId, from: me, target, startedAt: now, expiresAt: now + GRANT_MS, stopped: false };
    grants.set(g.id, g);
    for (const [id, old] of grants) if (old.stopped || old.expiresAt < now - GRANT_MS) grants.delete(id); // keep the map small
    void noteSession(g, false);
    return { ok: true, item: grantView(g) };
  }

  if (op === 'remote.stop') {
    const g = grants.get(String(a.grant_id ?? ''));
    if (g && g.clientNumber === clientNumber && g.userId === userId && !g.stopped) {
      g.stopped = true;
      void noteSession(g, true);
    }
    return { ok: true, item: { stopped: true } };
  }

  return fail('unknown_op');
}
