/**
 * Link T71 — keys on the devices (founder 3 Dec 2026; NLC AGREE 14:49, NMC AGREE 17:43). Pinned:
 *  1. every op needs a signed request that names a device;
 *  2. device.config answers all three keys: the client's own where set, else the app's; not_set_up when one is missing;
 *  3. a device registers its X25519 key; a new key replaces it and drops the blob sealed for the old one;
 *  4. device.keys lists only his current devices; a disconnected device is left out;
 *  5. device.secret.put stores only a blob of the agreed framing, only for a device of the same user that registered
 *     a key; device.secret.get answers only the calling device's own blob;
 *  6. these ops never reach suzi_act_log (they carry keys);
 *  7. Wiki first: a device key is an encrypted Wiki record (like his prints), never a table of its own.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// The Wiki sources, in memory. Device keys are encrypted Wiki records (Wiki first).
const config = new Map<string, string>();
const sources = new Map<string, { body: string; details: any; encrypt: boolean; kind: string }>();
const sid = (c: string, u: number, kind: string, ext: string) => `${c}|${u}|${kind}|${ext}`;
const rec = (deviceId: string, u = 2) => { const s = sources.get(sid('T', u, 'record', `device_key:${deviceId}`)); return s ? JSON.parse(s.body) : null; };
vi.mock('../src/services/wiki/wikiSources', () => ({
  sourceId: (c: string, u: number, kind: string, ext: string) => sid(c, u, kind, ext),
  readSource: async (_c: string, _u: number, id: string) => { const s = sources.get(id); return s ? { body: s.body } : null; },
  saveSource: async (i: any) => { sources.set(sid(i.clientNumber, i.userId, i.kind, i.externalId), { body: i.body, details: i.details, encrypt: i.encrypt, kind: i.kind }); return { id: 'x', created: true, textReplaced: true }; },
}));
vi.mock('../src/services/configService', () => ({
  getConfig: async (c: string, k: string) => config.get(`${c}:${k}`) ?? null,
  setConfig: async (c: string, k: string, v: string) => { config.set(`${c}:${k}`, v); },
  deleteConfig: async (c: string, k: string) => { config.delete(`${c}:${k}`); },
}));

import { DEFAULT_DEVICE_HEAR_MODEL, DEVICE_KEY_OPS, copyAppKeysToClient, hearStatus, isEncPubkey, isSealed, runDeviceKeyOp, setClientHear, setClientSpeechKeys, speechKeyStatus } from '../src/services/suzi/suziDeviceKeys';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't71-'));
const appFile = path.join(dir, 'keys.json');
const env = { DEVICE_SPEECH_KEYS_FILE: appFile } as NodeJS.ProcessEnv;
const APP = 'app-key-000000000000000000000000';
const OWN = 'own-key-111111111111111111111111';
const encKey = (n: number) => Buffer.alloc(32, n).toString('base64');
const sealedBlob = (n = 40) => Buffer.concat([Buffer.from('SDS1'), Buffer.alloc(32, 1), Buffer.alloc(12, 2), Buffer.alloc(n, 3)]).toString('base64');
const devices = [{ id: 'laptop', name: 'Laptop', os: 'macos' }, { id: 'phone', name: 'Phone', os: 'android' }];
const deps = { env, listDevices: async () => devices };
const signed = (deviceId: string) => ({ signatureVerified: true, deviceId });
const run = (op: string, a: Record<string, unknown>, deviceId = 'laptop', d: any = deps) => runDeviceKeyOp('T', 2, op, a, signed(deviceId), d);

beforeEach(() => { sources.clear(); config.clear(); fs.writeFileSync(appFile, JSON.stringify({ key: APP })); });

describe('T71 the gate', () => {
  it('every op is refused unsigned, and without a device', async () => {
    for (const op of DEVICE_KEY_OPS) {
      expect(await runDeviceKeyOp('T', 2, op, {}, { signatureVerified: false, deviceId: 'laptop' }, deps)).toMatchObject({ ok: false, error: 'unsigned' });
      expect(await runDeviceKeyOp('T', 2, op, {}, { signatureVerified: true, deviceId: null }, deps)).toMatchObject({ ok: false, error: 'unsigned' });
    }
  });
});

describe('T71 device.config', () => {
  it('one app key serves all three, and all three fields are answered', async () => {
    expect(await run('device.config', {})).toEqual({ ok: true, item: { stt: { key: APP }, tts: { key: APP }, chirp: { key: APP }, source: 'app', hear: null } });
  });
  it('hear (founder 8 Dec): null until an admin sets a Gemini key; then {provider, key, model}; never the Speech-to-Text key', async () => {
    const HEAR = 'gem-key-222222222222222222222222';
    expect(((await run('device.config', {})) as any).item.hear).toBeNull();
    expect(await hearStatus('T')).toEqual({ set: false, ends: null, model: DEFAULT_DEVICE_HEAR_MODEL });
    expect(await setClientHear('T', { key: 'short' })).toMatchObject({ ok: false });
    expect(await setClientHear('T', { model: 'gpt-4' })).toMatchObject({ ok: false });
    await setClientHear('T', { key: HEAR });
    expect(((await run('device.config', {})) as any).item.hear).toEqual({ provider: 'gemini', key: HEAR, model: DEFAULT_DEVICE_HEAR_MODEL });
    await setClientHear('T', { model: 'gemini-3.1-flash-lite' });
    expect(((await run('device.config', {})) as any).item.hear).toEqual({ provider: 'gemini', key: HEAR, model: 'gemini-3.1-flash-lite' });
    const st = await hearStatus('T');
    expect(st).toEqual({ set: true, ends: HEAR.slice(-4), model: 'gemini-3.1-flash-lite' });
    expect(JSON.stringify(st)).not.toContain(HEAR);
    // another client never sees it; '' removes the key and the model goes back to the app default
    expect((await runDeviceKeyOp('OTHER', 2, 'device.config', {}, signed('laptop'), deps) as any).item.hear).toBeNull();
    await setClientHear('T', { key: '', model: '' });
    expect(((await run('device.config', {})) as any).item.hear).toBeNull();
    expect((await hearStatus('T')).model).toBe(DEFAULT_DEVICE_HEAR_MODEL);
  });
  it("the client's own key wins where set; the rest stay the app's", async () => {
    expect(await setClientSpeechKeys('T', { tts: OWN })).toEqual({ ok: true });
    expect(await run('device.config', {})).toEqual({ ok: true, item: { stt: { key: APP }, tts: { key: OWN }, chirp: { key: APP }, source: 'mixed', hear: null } });
  });
  it('copied to the client: the keys are the client\'s own and survive a change of the app\'s', async () => {
    expect(await copyAppKeysToClient('T', env)).toEqual({ ok: true, copied: 3 });
    fs.writeFileSync(appFile, JSON.stringify({ key: 'another-app-key-2222222222222222' }));
    expect((await run('device.config', {}) as any).item).toMatchObject({ stt: { key: APP }, source: 'client' });
  });
  it('not_set_up when a key is missing; another client never sees this client\'s key', async () => {
    fs.writeFileSync(appFile, JSON.stringify({ tts: APP, chirp: APP }));
    expect(await run('device.config', {})).toMatchObject({ ok: false, error: 'not_set_up' });
    await setClientSpeechKeys('T', { stt: OWN });
    expect((await run('device.config', {}) as any).ok).toBe(true);
    expect(await runDeviceKeyOp('OTHER', 9, 'device.config', {}, signed('x'), deps)).toMatchObject({ ok: false, error: 'not_set_up' });
  });
  it('Chirp with no key of its own uses the Speech-to-Text key (founder 3 Dec: STT and TTS set, Chirp empty)', async () => {
    fs.writeFileSync(appFile, JSON.stringify({}));
    await setClientSpeechKeys('T', { stt: OWN, tts: OWN });
    expect(await run('device.config', {})).toEqual({ ok: true, item: { stt: { key: OWN }, tts: { key: OWN }, chirp: { key: OWN }, source: 'client', hear: null } });
    expect((await speechKeyStatus('T', env)).chirp).toEqual({ set: true, source: 'stt', ends: OWN.slice(-4) });
    await setClientSpeechKeys('T', { stt: '' });
    expect(await run('device.config', {})).toMatchObject({ ok: false, error: 'not_set_up' });
    expect((await speechKeyStatus('T', env)).chirp.set).toBe(false);
  });
  it('a bad key is refused; the status never shows a key', async () => {
    expect(await setClientSpeechKeys('T', { stt: 'short' })).toMatchObject({ ok: false });
    await setClientSpeechKeys('T', { stt: OWN });
    const st = await speechKeyStatus('T', env);
    expect(st.stt).toEqual({ set: true, source: 'client', ends: OWN.slice(-4) });
    expect(JSON.stringify(st)).not.toContain(OWN);
    await setClientSpeechKeys('T', { stt: '' });
    expect((await speechKeyStatus('T', env)).stt.source).toBe('app');
  });
});

describe('T71 the device keys and the sealed AI key', () => {
  it('a device registers its key; the same again changes nothing; a new key replaces it and drops the old blob', async () => {
    expect(await run('device.enckey.put', { enc_pubkey: 'nope' }, 'phone')).toMatchObject({ ok: false, error: 'bad_key' });
    expect(await run('device.enckey.put', { enc_pubkey: encKey(1) }, 'phone')).toEqual({ ok: true, item: { device_id: 'phone', registered: true, replaced: false } });
    await run('device.secret.put', { device_id: 'phone', sealed: sealedBlob() }, 'laptop');
    expect(await run('device.enckey.put', { enc_pubkey: encKey(1) }, 'phone')).toMatchObject({ item: { replaced: false } });
    expect(rec('phone').sealed).toBe(sealedBlob());
    expect(await run('device.enckey.put', { enc_pubkey: encKey(9) }, 'phone')).toMatchObject({ ok: true, item: { replaced: true } });
    expect(rec('phone')).toMatchObject({ enc_pubkey: encKey(9), sealed: null });
    expect(await run('device.secret.get', {}, 'phone')).toMatchObject({ ok: false, error: 'not_found' });
  });
  it('device.keys lists his current devices only', async () => {
    await run('device.enckey.put', { enc_pubkey: encKey(1) }, 'laptop');
    await run('device.enckey.put', { enc_pubkey: encKey(2) }, 'phone');
    await run('device.enckey.put', { enc_pubkey: encKey(3) }, 'gone');
    const out: any = await run('device.keys', {}, 'laptop');
    expect(out.item.map((d: any) => d.device_id)).toEqual(['laptop', 'phone']);
    expect(out.item[1]).toMatchObject({ enc_pubkey: encKey(2), name: 'Phone', os: 'android', has_secret: false, self: false });
    expect(out.item[0].self).toBe(true);
  });
  it('the laptop seals for the phone; only the phone reads it', async () => {
    await run('device.enckey.put', { enc_pubkey: encKey(2) }, 'phone');
    expect(await run('device.secret.get', {}, 'phone')).toMatchObject({ ok: false, error: 'not_found' });
    expect(await run('device.secret.put', { device_id: 'phone', sealed: sealedBlob() }, 'laptop')).toEqual({ ok: true, item: { stored: true, device_id: 'phone' } });
    expect(await run('device.secret.get', {}, 'phone')).toMatchObject({ ok: true, item: { sealed: sealedBlob(), from_device_id: 'laptop' } });
    expect(await run('device.secret.get', {}, 'laptop')).toMatchObject({ ok: false, error: 'not_found' });
    expect(await runDeviceKeyOp('T', 3, 'device.secret.get', {}, signed('phone'), deps)).toMatchObject({ ok: false, error: 'not_found' });
  });
  it('refused: a wrong framing, a device of nobody, a device without a key, a disconnected device', async () => {
    await run('device.enckey.put', { enc_pubkey: encKey(2) }, 'phone');
    expect(await run('device.secret.put', { device_id: 'phone', sealed: Buffer.alloc(80, 1).toString('base64') })).toMatchObject({ ok: false, error: 'bad_sealed' });
    expect(await run('device.secret.put', { device_id: 'phone', sealed: sealedBlob(9000) })).toMatchObject({ ok: false, error: 'bad_sealed' });
    expect(await run('device.secret.put', { device_id: 'stranger', sealed: sealedBlob() })).toMatchObject({ ok: false, error: 'not_found' });
    expect(await run('device.secret.put', { device_id: 'laptop', sealed: sealedBlob() }, 'phone')).toMatchObject({ ok: false, error: 'no_key' });
    await run('device.secret.put', { device_id: 'phone', sealed: sealedBlob() });
    const gone = { env, listDevices: async () => [devices[0]] };
    expect(await run('device.secret.get', {}, 'phone', gone)).toMatchObject({ ok: false, error: 'not_found' });
    expect(await run('device.keys', {}, 'phone', { env, listDevices: async () => { throw new Error('down'); } })).toMatchObject({ ok: false, error: 'failed' });
  });
  it('shape checks', () => {
    expect(isEncPubkey(encKey(5))).toBe(true);
    expect(isEncPubkey(Buffer.alloc(31).toString('base64'))).toBe(false);
    expect(isSealed(sealedBlob())).toBe(true);
    expect(isSealed(sealedBlob(10))).toBe(false);
  });
});

describe('T71 nothing with a key reaches the act log', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/services/suzi/suziAct.ts'), 'utf8');
  it('the device key ops are answered before the act log is touched, and are in ACT_OPS', () => {
    expect(src).toContain('...DEVICE_KEY_OPS] as const');
    const branch = src.indexOf('(DEVICE_KEY_OPS as readonly string[]).includes(req.op)');
    const firstLog = src.indexOf('suziActLog', src.indexOf('export async function act('));
    expect(branch).toBeGreaterThan(0);
    expect(firstLog).toBeGreaterThan(branch);
    const body = src.slice(branch, src.indexOf('// Link T57 (both AGREE 28 Nov)', branch));
    expect(body).not.toMatch(/out\.item[^?]*\b(key|sealed)\b/);
    expect(body).toContain('return { status: statusOf(out.error)');
  });
  it('Wiki first: a device key is one encrypted Wiki record that stays in Nexeo; the service has no table of its own', async () => {
    await run('device.enckey.put', { enc_pubkey: encKey(2) }, 'phone');
    const s = sources.get(sid('T', 2, 'record', 'device_key:phone'))!;
    expect(s).toMatchObject({ kind: 'record', encrypt: true, details: { type: 'device_key', device_id: 'phone' } });
    const { sourceStaysInNexeo } = await vi.importActual<any>('../src/services/wiki/knowledgeModel');
    expect(sourceStaysInNexeo({ kind: 'record', details: s.details })).toBe(true);
    const svc = fs.readFileSync(path.join(__dirname, '../src/services/suzi/suziDeviceKeys.ts'), 'utf8');
    expect(svc).not.toMatch(/prisma|CREATE TABLE|\$queryRaw|\$executeRaw/);
  });
});
