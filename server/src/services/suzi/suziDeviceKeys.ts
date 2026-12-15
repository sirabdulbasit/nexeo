/**
 * Link T71 — keys on the devices (founder 3 Dec 2026; NLC AGREE 14:49, NMC AGREE 17:43).
 *
 * "Keys are held at NMC and NLC separately, both will run it directly using keys, not to pass data to Nexeo or each
 * other. Same for LLM (where NMC will use key of NLC)." So Nexeo hands each device the client's speech keys once it
 * has signed in, and carries the AI key between two devices of one user as a blob it cannot open.
 *
 *   device.config      {}                       -> {stt:{key}, tts:{key}, chirp:{key}, source, hear}   callable at any time
 *                      hear = {provider:'gemini', key, model} | null (founder 8 Dec 2026: the phone hears with Gemini
 *                      directly, as the laptop does; always answered, null until an admin sets the key)
 *   device.enckey.put  {enc_pubkey}             -> {device_id, registered, replaced}   the device's X25519 public key
 *   device.keys        {}                       -> [{device_id, enc_pubkey, since, name, os}]    his own devices only
 *   device.secret.put  {device_id, sealed}      -> {stored}                  sealed for another device of the same user
 *   device.secret.get  {}                       -> {sealed, from_device_id, at} for the calling device, or not_found
 *
 * Every op needs a request signed with a registered device key. None passes through suzi_act_log (it keeps args and
 * answers, and these carry keys); suziAct writes an audit line without them. Nothing here logs a key or a blob.
 *
 * Wiki first (founder 13 Nov: nothing stored outside the Wiki): each device's sealing key and the blob sealed for it
 * are one encrypted Wiki record of the user (kind 'record', details.type 'device_key', id `device_key:<device_id>`),
 * stored like his face and voice prints. The builder makes no note of it, and it always stays in Nexeo.
 *
 * The speech keys: the client's own (configService, encrypted at rest) when set, else the app's
 * (a root-only file, the founder's). `source` says which. A device that Google refuses reads device.config again.
 */
import fs from 'fs';
import { getConfig, setConfig, deleteConfig } from '../configService';
import createLogger from '../../utils/logger';

const log = createLogger('suzi-device-keys');

export const DEVICE_KEY_OPS = ['device.config', 'device.enckey.put', 'device.keys', 'device.secret.put', 'device.secret.get'] as const;
export const SPEECH_KEY_KINDS = ['stt', 'tts', 'chirp'] as const;
export type SpeechKeyKind = (typeof SPEECH_KEY_KINDS)[number];
export type SpeechKeys = Record<SpeechKeyKind, string>;
export const DEFAULT_APP_KEYS_FILE = '/root/secrets/nexeo-device-speech-keys.json';
export const MAX_SEALED_CHARS = 8 * 1024;
const configKey = (k: SpeechKeyKind) => `device_speech_${k}_key`;

/** The hearing key (founder 8 Dec 2026, NMC AGREE): a Gemini key the device hears with directly. The client's own
 *  only: the Speech-to-Text key is refused by Gemini (checked 8 Dec), so it is never used in its place. */
export const HEAR_KEY_CONFIG = 'device_hear_gemini_key';
export const HEAR_MODEL_CONFIG = 'device_hear_gemini_model';
/** The app default. 15 Dec 2026 (DEF-546): Google answers 404 for gemini-2.5-flash on a new key ("no longer available to
 *  new users") and names gemini-3.5-flash-lite, which answered 200 with the client's key. An admin can set another. */
export const DEFAULT_DEVICE_HEAR_MODEL = 'gemini-3.5-flash-lite';
export const looksLikeHearModel = (v: string) => /^gemini-[a-z0-9.-]{1,40}$/.test(v);
export type HearConfig = { provider: 'gemini'; key: string; model: string };

export async function hearConfigFor(clientNumber: string): Promise<HearConfig | null> {
  const key = clean(await getConfig(clientNumber, HEAR_KEY_CONFIG).catch(() => null));
  if (!key) return null;
  const model = clean(await getConfig(clientNumber, HEAR_MODEL_CONFIG).catch(() => null));
  return { provider: 'gemini', key, model: looksLikeHearModel(model) ? model : DEFAULT_DEVICE_HEAR_MODEL };
}

/** For the Settings screen: never the key. */
export async function hearStatus(clientNumber: string): Promise<{ set: boolean; ends: string | null; model: string }> {
  const h = await hearConfigFor(clientNumber);
  const model = clean(await getConfig(clientNumber, HEAR_MODEL_CONFIG).catch(() => null));
  return { set: !!h, ends: h ? h.key.slice(-4) : null, model: h?.model ?? (looksLikeHearModel(model) ? model : DEFAULT_DEVICE_HEAR_MODEL) };
}

/** A key sets it, '' removes it, undefined leaves it. The same for the model ('' = the app default again). */
export async function setClientHear(clientNumber: string, v: { key?: unknown; model?: unknown }): Promise<{ ok: true } | { ok: false; error: string }> {
  const key = typeof v.key === 'string' ? v.key.trim() : undefined;
  const model = typeof v.model === 'string' ? v.model.trim() : undefined;
  if (key && !looksLikeKey(key)) return { ok: false, error: 'The hearing key does not look like a key' };
  if (model && !looksLikeHearModel(model)) return { ok: false, error: 'The hearing model is a Gemini model id, for example gemini-3.5-flash-lite' };
  if (key !== undefined) {
    if (key) await setConfig(clientNumber, HEAR_KEY_CONFIG, key, true, "The client's own Gemini key its devices hear with (founder 8 Dec 2026)");
    else await deleteConfig(clientNumber, HEAR_KEY_CONFIG).catch(() => undefined);
  }
  if (model !== undefined) {
    if (model) await setConfig(clientNumber, HEAR_MODEL_CONFIG, model, false, 'The Gemini model the devices hear with');
    else await deleteConfig(clientNumber, HEAR_MODEL_CONFIG).catch(() => undefined);
  }
  return { ok: true };
}

type Result = { ok: true; item: unknown } | { ok: false; error: string; detail?: string };
const fail = (error: string, detail?: string): Result => ({ ok: false, error, ...(detail ? { detail } : {}) });
type Gate = { signatureVerified: boolean; deviceId?: string | null };
export type OwnDevice = { id: string; name: string; os: string };
type Deps = { env?: NodeJS.ProcessEnv; listDevices?: (clientNumber: string, userId: number) => Promise<OwnDevice[]> };

const clean = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
/** A Google key is printable, no spaces, 20 to 400 characters. Checked for shape only; Google is the judge of it. */
export const looksLikeKey = (v: string) => /^[\x21-\x7e]{20,400}$/.test(v);
/** base64 of exactly 32 raw bytes (an X25519 public key). */
export function isEncPubkey(v: string): boolean {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(v)) return false;
  return Buffer.from(v, 'base64').length === 32;
}
/** The agreed framing: base64 of "SDS1" || eph_pub(32) || nonce(12) || ct+tag(>=17). Shape only: Nexeo cannot open it. */
export function isSealed(v: string): boolean {
  if (!v || v.length > MAX_SEALED_CHARS || !/^[A-Za-z0-9+/]+={0,2}$/.test(v)) return false;
  const b = Buffer.from(v, 'base64');
  return b.length >= 4 + 32 + 12 + 17 && b.subarray(0, 4).toString('latin1') === 'SDS1';
}

/** The app's keys (the founder's), from a root-only file: {stt, tts, chirp} or {key} for one key serving all three. */
export function appSpeechKeys(env: NodeJS.ProcessEnv = process.env): Partial<SpeechKeys> {
  try {
    const j = JSON.parse(fs.readFileSync(env.DEVICE_SPEECH_KEYS_FILE || DEFAULT_APP_KEYS_FILE, 'utf8'));
    const one = clean(j?.key);
    const out: Partial<SpeechKeys> = {};
    for (const k of SPEECH_KEY_KINDS) { const v = clean(j?.[k]) || one; if (looksLikeKey(v)) out[k] = v; }
    return out;
  } catch { return {}; }
}

async function clientSpeechKeys(clientNumber: string): Promise<Partial<SpeechKeys>> {
  const out: Partial<SpeechKeys> = {};
  for (const k of SPEECH_KEY_KINDS) { const v = clean(await getConfig(clientNumber, configKey(k)).catch(() => null)); if (v) out[k] = v; }
  return out;
}

/** What a device gets: the client's key where the client has one, else the app's. null when any of the three is missing. */
export async function speechKeysFor(clientNumber: string, env: NodeJS.ProcessEnv = process.env): Promise<{ keys: SpeechKeys; source: 'client' | 'app' | 'mixed' } | null> {
  const own = await clientSpeechKeys(clientNumber);
  const app = appSpeechKeys(env);
  const keys = {} as SpeechKeys;
  let fromClient = 0;
  for (const k of SPEECH_KEY_KINDS) {
    // Chirp is a Google Speech-to-Text model (founder's screen, 3 Dec 18:30: STT and TTS set, Chirp left empty, so every
    // device got not_set_up). With no Chirp key of its own it uses the Speech-to-Text key, which reaches the same API.
    const v = own[k] ?? app[k] ?? (k === 'chirp' ? own.stt ?? app.stt : undefined);
    if (!v) return null;
    keys[k] = v;
    if (own[k] ?? (k === 'chirp' && !app.chirp ? own.stt : undefined)) fromClient += 1;
  }
  return { keys, source: fromClient === 3 ? 'client' : fromClient === 0 ? 'app' : 'mixed' };
}

/** For the Settings screen: what is configured, never a key. `ends` is the last 4 characters, to tell two keys apart. */
export type KeySource = 'client' | 'app' | 'stt' | null;
export async function speechKeyStatus(clientNumber: string, env: NodeJS.ProcessEnv = process.env): Promise<Record<SpeechKeyKind, { set: boolean; source: KeySource; ends: string | null }>> {
  const own = await clientSpeechKeys(clientNumber);
  const app = appSpeechKeys(env);
  const out = {} as Record<SpeechKeyKind, { set: boolean; source: KeySource; ends: string | null }>;
  for (const k of SPEECH_KEY_KINDS) {
    const v = own[k] ?? app[k];
    out[k] = { set: !!v, source: own[k] ? 'client' : app[k] ? 'app' : null, ends: v ? v.slice(-4) : null };
  }
  // Chirp with no key of its own uses the Speech-to-Text key (see speechKeysFor).
  if (!out.chirp.set && out.stt.set) out.chirp = { set: true, source: 'stt', ends: out.stt.ends };
  return out;
}

/** The client's own keys. A value sets it, '' removes it (the app's key applies again), undefined leaves it. */
export async function setClientSpeechKeys(clientNumber: string, v: Partial<Record<SpeechKeyKind, string>>): Promise<{ ok: true } | { ok: false; error: string }> {
  for (const k of SPEECH_KEY_KINDS) { const x = v[k]; if (typeof x === 'string' && x.trim() && !looksLikeKey(x.trim())) return { ok: false, error: `The ${k.toUpperCase()} key does not look like a key` }; }
  for (const k of SPEECH_KEY_KINDS) {
    const x = v[k];
    if (typeof x !== 'string') continue;
    if (x.trim()) await setConfig(clientNumber, configKey(k), x.trim(), true, `T71: the client's own ${k.toUpperCase()} key, handed to its devices`);
    else await deleteConfig(clientNumber, configKey(k)).catch(() => undefined);
  }
  return { ok: true };
}

/** "Copied to client" (founder 3 Dec): the app's keys become the client's own, so a later change of the app's leaves it alone. */
export async function copyAppKeysToClient(clientNumber: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true; copied: number } | { ok: false; error: string }> {
  const app = appSpeechKeys(env);
  const have = SPEECH_KEY_KINDS.filter((k) => app[k]);
  if (!have.length) return { ok: false, error: 'The app has no speech keys yet' };
  for (const k of have) await setConfig(clientNumber, configKey(k), app[k]!, true, `T71: the client's own ${k.toUpperCase()} key, copied from the app`);
  return { ok: true, copied: have.length };
}

async function gatewayDevices(clientNumber: string, userId: number): Promise<OwnDevice[]> {
  const { listDevices } = await import('./gatewayAdminClient');
  return (await listDevices({ userId, clientNumber, displayName: '' })).map((d) => ({ id: d.id, name: d.name, os: d.os }));
}

type KeyRecord = { enc_pubkey: string; created_at: string; sealed: string | null; sealed_by: string | null; sealed_at: string | null };
const recordId = (deviceId: string) => `device_key:${deviceId}`;

async function readKey(clientNumber: string, userId: number, deviceId: string): Promise<KeyRecord | null> {
  const { sourceId, readSource } = await import('../wiki/wikiSources');
  const src = await readSource(clientNumber, userId, sourceId(clientNumber, userId, 'record', recordId(deviceId)));
  if (!src?.body) return null;
  try { const v = JSON.parse(src.body); return typeof v?.enc_pubkey === 'string' ? v as KeyRecord : null; } catch { return null; }
}

async function writeKey(clientNumber: string, userId: number, deviceId: string, rec: KeyRecord): Promise<void> {
  const { saveSource } = await import('../wiki/wikiSources');
  await saveSource({
    clientNumber, userId, kind: 'record', externalId: recordId(deviceId), title: `Device key: ${deviceId.slice(0, 8)}`,
    occurredAt: new Date(rec.created_at), body: JSON.stringify(rec), encrypt: true,
    details: { type: 'device_key', device_id: deviceId, has_secret: !!rec.sealed },
  });
}

export async function runDeviceKeyOp(clientNumber: string, userId: number, op: string, a: Record<string, unknown>, gate: Gate, deps: Deps = {}): Promise<Result> {
  if (!(DEVICE_KEY_OPS as readonly string[]).includes(op)) return fail('unknown_op');
  if (!gate.signatureVerified) return fail('unsigned', 'device keys need a request signed with a registered device key (T71)');
  const deviceId = clean(gate.deviceId);
  if (!deviceId) return fail('unsigned', 'the request names no device');

  if (op === 'device.config') {
    const got = await speechKeysFor(clientNumber, deps.env);
    if (!got) return fail('not_set_up', 'the speech keys are not configured at Nexeo yet');
    return { ok: true, item: { stt: { key: got.keys.stt }, tts: { key: got.keys.tts }, chirp: { key: got.keys.chirp }, source: got.source, hear: await hearConfigFor(clientNumber) } };
  }

  if (op === 'device.enckey.put') {
    const enc = clean(a.enc_pubkey);
    if (!isEncPubkey(enc)) return fail('bad_key', 'enc_pubkey is base64 of a raw 32-byte X25519 public key');
    // The request is signed with the device's own signing key, so only the device itself can set or change this.
    // A changed key drops the blob sealed for the old one: it could no longer be opened.
    const before = await readKey(clientNumber, userId, deviceId);
    if (before?.enc_pubkey === enc) return { ok: true, item: { device_id: deviceId, registered: true, replaced: false } };
    await writeKey(clientNumber, userId, deviceId, { enc_pubkey: enc, created_at: new Date().toISOString(), sealed: null, sealed_by: null, sealed_at: null });
    return { ok: true, item: { device_id: deviceId, registered: true, replaced: !!before } };
  }

  // The other three need his current devices: a device he disconnected gets no key and no blob.
  let own: OwnDevice[];
  try { own = await (deps.listDevices ?? gatewayDevices)(clientNumber, userId); }
  catch (e) { log.warn('device list failed', { op, error: (e as Error).message }); return fail('failed', 'the device list could not be read; try again'); }
  const live = new Map(own.map((d) => [d.id, d]));

  if (op === 'device.keys') {
    const out = [];
    for (const d of own) {
      const r = await readKey(clientNumber, userId, d.id);
      if (r) out.push({ device_id: d.id, enc_pubkey: r.enc_pubkey, since: r.created_at, name: d.name, os: d.os, has_secret: !!r.sealed, self: d.id === deviceId });
    }
    return { ok: true, item: out };
  }

  if (op === 'device.secret.put') {
    const target = clean(a.device_id);
    const sealed = clean(a.sealed);
    if (!target || !live.has(target)) return fail('not_found', 'no such device of this user');
    if (!isSealed(sealed)) return fail('bad_sealed', 'sealed is base64 of SDS1 || eph_pub(32) || nonce(12) || ct+tag, at most 8 KB');
    const rec = await readKey(clientNumber, userId, target);
    if (!rec) return fail('no_key', 'that device has not registered its key yet (device.enckey.put)');
    await writeKey(clientNumber, userId, target, { ...rec, sealed, sealed_by: deviceId, sealed_at: new Date().toISOString() });
    return { ok: true, item: { stored: true, device_id: target } };
  }

  // device.secret.get: only ever the calling device's own blob.
  if (!live.has(deviceId)) return fail('not_found');
  const row = await readKey(clientNumber, userId, deviceId);
  if (!row?.sealed) return fail('not_found');
  return { ok: true, item: { sealed: row.sealed, from_device_id: row.sealed_by, at: row.sealed_at } };
}
