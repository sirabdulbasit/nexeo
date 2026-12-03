/**
 * W-1 "Wiki first", Nexeo's side (Functional Charter, section "Wiki first", agreed by the founder 13 Nov 2026 16:25:47
 * PKT with S1–S3). Everything Suzi captures is placed in the Wiki, through the Wiki's own door only:
 *
 *   identity.put    {kind: voiceprint|faceprint|voice_sample, data, model}  signed + confirmed. An encrypted 'record'
 *                   source per kind (S2: readable only by his own devices, used only to verify him).
 *   identity.get    {kind}                                             answers his own device only (the act is his).
 *   identity.delete {kind}                                             signed. not_yet until the Wiki has a removal door.
 *   profile.update  {notes[{key, value, evidence_count, updated}]}      confirmed. One note "How to work with <user>";
 *                   the pack returns it as profile{} (USER learning only; GENERIC goes to Suzi Master as learning.note).
 *   device.report   {settings, audit[], usage}                         daily. One 'record' source per device per day.
 */
import prisma from '../../db/prisma';
import { ExternalKnowledgeRefused } from '../wiki/knowledgeModel';

type Args = Record<string, unknown>;
type Result = { ok: true; item: unknown } | { ok: false; error: string; detail?: string };
const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const fail = (error: string, detail?: string): Result => ({ ok: false, error, ...(detail ? { detail } : {}) });

export const W1_OPS = ['identity.put', 'identity.get', 'identity.delete', 'profile.update', 'device.report'] as const;
export const IDENTITY_KINDS = ['voiceprint', 'faceprint', 'voice_sample'] as const;
const MAX_IDENTITY_BYTES = 3 * 1024 * 1024;
const MAX_REPORT_BYTES = 256 * 1024;

const identityId = (kind: string) => `identity:${kind}`;
/** S2: identity ops go live together, only once identity.delete can remove a print from the Wiki everywhere. */
export const IDENTITY_LIVE = true; // the Wiki's removeSource is live (D-244, 13 Nov): put, get and delete go live together

async function userName(clientNumber: string, userId: number): Promise<string> {
  const u = await prisma.user.findFirst({ where: { id: userId, clientNumber } as any, select: { name: true, email: true } as any }).catch(() => null) as any;
  return String(u?.name || u?.email || `User ${userId}`);
}
export const profileTitle = (name: string) => `How to work with ${name}`;
/** T36 (18 Nov): raw habit data Suzi sends for Nexeo's learning curve. Stored and returned in profile{} exactly as
 *  sent, but never printed as a line of the readable note (they are not sentences about him). */
export const RAW_PROFILE_KEYS = ['brief.history', 'speech.counts', 'learned.speech_weeks'] as const;

/**
 * T36 learning curve (both AGREE 18 Nov 14:33, with Suzi's caution): counting only, no AI call, so no cost.
 *  - learned.brief_order: the brief's parts, the ones he opens first, the ones he skips or stops later. A part is never
 *    removed: "skips it most" makes it shorter or later, never gone; on his "yes" he still gets every part.
 *  - learned.brief.<part>: "more detail" | "shorter" | "as is".
 *  - learned.english_share_by_week: his English share of words per week (from the totals' weekly differences).
 * Skips sent before 19 Nov 2026 count half (Suzi counted silence as a skip until then).
 */
export const SKIP_FULL_FROM = Date.parse('2026-11-19T00:00:00+05:00');
const ANSWER_SCORE: Record<string, number> = { details: 1, acted: 1, skipped: -1, stopped: -1 };
export function learnCurve(merged: Record<string, any>, now = new Date()): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const hist = merged['profile.brief.history']?.value;
  if (hist && typeof hist === 'object' && !Array.isArray(hist)) {
    const skipW = now.getTime() < SKIP_FULL_FROM ? 0.5 : 1;
    const parts = Object.keys(hist).filter((k) => Array.isArray(hist[k]));
    const score = new Map<string, number>();
    parts.forEach((part) => {
      const answers: string[] = (hist[part] as unknown[]).map(String).slice(-8);
      const total = answers.reduce((n, x) => n + (ANSWER_SCORE[x] ?? 0) * (x === 'skipped' ? skipW : 1), 0);
      const avg = answers.length ? total / answers.length : 0;
      score.set(part, avg);
      out[`learned.brief.${part}`] = avg >= 0.25 ? 'more detail' : avg <= -0.25 ? 'shorter' : 'as is';
    });
    if (parts.length) out['learned.brief_order'] = [...parts].sort((x, y) => (score.get(y)! - score.get(x)!) || parts.indexOf(x) - parts.indexOf(y));
  }
  const counts = merged['profile.speech.counts']?.value;
  if (counts && typeof counts === 'object') {
    const en = Number(counts.english_words) || 0; const ur = Number(counts.urdu_words) || 0;
    const d = new Date(now); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday of this week
    const week = d.toISOString().slice(0, 10);
    const weeks: Record<string, { english_words: number; urdu_words: number }> = { ...(merged['profile.learned.speech_weeks']?.value ?? {}) };
    weeks[week] = { english_words: en, urdu_words: ur }; // the totals as they stand this week
    const keys = Object.keys(weeks).sort().slice(-12);
    const kept: typeof weeks = {}; for (const k of keys) kept[k] = weeks[k];
    out['learned.speech_weeks'] = kept;
    const share: Record<string, number> = {};
    keys.forEach((k, i) => {
      const prev = i ? kept[keys[i - 1]] : { english_words: 0, urdu_words: 0 };
      const e = kept[k].english_words - prev.english_words; const u = kept[k].urdu_words - prev.urdu_words;
      if (e + u > 0) share[k] = Math.round((e / (e + u)) * 100) / 100;
    });
    out['learned.english_share_by_week'] = share;
  }
  return out;
}
/**
 * T55 (founder 27 Nov, the daily greeting: "how is your daughter", "how was your journey to Karachi"; agreed with
 * Suzi-Builder 17:32): his personal matters are kept under `personal.<id>`. They are stored and returned to his own
 * Suzi in profile{}, and nothing else: never a line of the note's text and never a source of their own, so the
 * knowledge search, the on-open advice, the outlook and the Wiki's builder, which all read text, cannot find them.
 */
export const isPersonalKey = (k: string) => k.startsWith('personal.');
/** A key that is kept and returned but never printed in the note's text. */
export const isRawKey = (k: string) => (RAW_PROFILE_KEYS as readonly string[]).includes(k) || isPersonalKey(k);

/** Founder 3 Dec 2026: a key he set himself in an app's Settings (signature, wake and stop phrases), not something learned about him. */
export const isSettingKey = (k: string) => k.startsWith('assistant.') || k.startsWith('email.') || k.startsWith('settings.');

/** T70 (founder 3 Dec 2026): something heard once is kept but is not a fact yet: no reader gets it, no line prints it. */
export const isHeardOnce = (record: unknown) => !!record && typeof record === 'object' && (record as any).state === 'heard_once';

/** T70: his profile note's records as stored ({value, evidence_count, updated, state?, pending?} by key, without `profile.`). For the memory gate only. */
export async function profileRecords(clientNumber: string, userId: number): Promise<Record<string, any>> {
  const { getNote } = await import('../wiki/wikiStore');
  const n = await getNote(clientNumber, userId, { title: profileTitle(await userName(clientNumber, userId)) }).catch(() => null);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries((n?.properties ?? {}) as Record<string, any>)) if (k.startsWith('profile.') && v && typeof v === 'object') out[k.slice(8)] = v;
  return out;
}

/** His profile note's facts, for the pack's profile{} (key -> value). null when there is none or it cannot be read. */
export async function profileOf(clientNumber: string, userId: number): Promise<Record<string, unknown> | null> {
  const { getNote } = await import('../wiki/wikiStore');
  const n = await getNote(clientNumber, userId, { title: profileTitle(await userName(clientNumber, userId)) }).catch(() => null);
  const p = (n?.properties ?? {}) as Record<string, any>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (k.startsWith('profile.') && v && typeof v === 'object' && !isHeardOnce(v)) out[k.slice(8)] = (v as any).value;
  return Object.keys(out).length ? out : null;
}

export async function runW1Op(clientNumber: string, userId: number, op: string, a: Args, confirmed: boolean,
  gate: { signatureVerified: boolean; deviceId?: string | null; from?: 'settings' | 'gate' }): Promise<Result> {
  const { sourceId, saveSource, readSource } = await import('../wiki/wikiSources');
  const writer = { clientNumber, userId };

  if (op === 'identity.put' || op === 'identity.get' || op === 'identity.delete') {
    const kind = text(a.kind);
    if (!(IDENTITY_KINDS as readonly string[]).includes(kind)) return fail('bad_kind', 'kind is voiceprint, faceprint or voice_sample');
    // S2 (founder's safeguard): identity must be deletable everywhere. Until the Wiki has a removal door, NONE of the
    // identity ops is live: storing a print that cannot be deleted would break S2 (Suzi Master, 13 Nov; option (a)).
    if (!IDENTITY_LIVE) return fail('not_yet', 'identity storage waits until it can also be deleted (W-1, S2); nothing was stored');
    if (op === 'identity.get') {
      const src = await readSource(clientNumber, userId, sourceId(clientNumber, userId, 'record', identityId(kind))).catch(() => null);
      if (!src?.body) return fail('not_found');
      try { const v = JSON.parse(src.body); return { ok: true, item: { kind, data: v.data, model: v.model ?? null, at: v.at ?? null } }; }
      catch { return fail('not_found'); }
    }
    if (!confirmed) return fail('needs_confirmation');
    if (!gate.signatureVerified) return fail('needs_signature', 'identity changes are signed by the device (W-1, S2)');
    if (op === 'identity.delete') {
      // S2: deleting removes it everywhere: the source, its marks and every citation, in one transaction (removeSource).
      const { removeSource } = await import('../wiki/wikiStore');
      const r: any = await removeSource(writer, sourceId(clientNumber, userId, 'record', identityId(kind)));
      return r?.removed ? { ok: true, item: { kind, deleted: true } } : fail('not_found');
    }
    const data = text(a.data);
    if (!data) return fail('bad_data');
    if (Buffer.byteLength(data) > MAX_IDENTITY_BYTES) return fail('too_big', 'at most 3 MB');
    const model = text(a.model).slice(0, 100) || null;
    const at = new Date().toISOString();
    await saveSource({
      clientNumber, userId, kind: 'record', externalId: identityId(kind), title: `Identity: ${kind}`, occurredAt: new Date(),
      body: JSON.stringify({ data, model, at }), encrypt: true,
      details: { type: 'identity', kind, model, bytes: Buffer.byteLength(data), device_id: gate.deviceId ?? null },
    });
    return { ok: true, item: { kind, stored: true, at } };
  }

  if (op === 'profile.update') {
    if (!confirmed) return fail('needs_confirmation');
    // Suzi 25 Nov 13:25: one setting may come as {key, value} (e.g. email.signature from his Settings), not notes[].
    const notes = Array.isArray(a.notes) ? (a.notes as any[]).slice(0, 100)
      : typeof a.key === 'string' && a.value !== undefined ? [{ key: a.key, value: a.value, evidence_count: 0, updated: new Date().toISOString() }] : [];
    const clean = notes
      .map((n) => ({ key: text(n?.key).slice(0, 80), value: n?.value, evidence_count: Number(n?.evidence_count) || 0, updated: text(n?.updated) || new Date().toISOString(),
        // T70: only Nexeo's own memory gate sets a state or a pending value; a device cannot send them.
        ...(gate.from === 'gate' && n?.state === 'heard_once' ? { state: 'heard_once' as const } : {}),
        ...(gate.from === 'gate' && typeof n?.pending === 'string' && n.pending ? { pending: n.pending as string } : {}) }))
      .filter((n) => /^[a-z0-9_.-]+$/i.test(n.key) && !n.key.startsWith('learned.') && n.value !== undefined && JSON.stringify(n.value).length <= 2000);
    if (!clean.length) return fail('bad_notes', 'notes[{key, value, evidence_count, updated}]');
    const { writeNote, getNote } = await import('../wiki/wikiStore');
    const name = await userName(clientNumber, userId);
    const title = profileTitle(name);
    // W-1 (charter, 16 Nov): an empty value means he asked her to forget it. The key leaves the note, and
    // its source is removed with every citation (forgotten everywhere, as identity.delete does).
    const forgotten = (v: unknown) => v === '' || v === null;
    const props: Record<string, unknown> = {};
    for (const n of clean) props[`profile.${n.key}`] = forgotten(n.value) ? null
      : { value: n.value, evidence_count: n.evidence_count, updated: n.updated, ...('state' in n ? { state: n.state } : {}), ...('pending' in n ? { pending: n.pending } : {}) };
    const existing = await getNote(clientNumber, userId, { title }).catch(() => null);
    const merged: Record<string, any> = { ...((existing?.properties ?? {}) as Record<string, any>), ...props };
    for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
    // T36: the learning curve, re-counted whenever his habits change (never from Suzi's keys of the same name).
    if (clean.some((n) => n.key === 'brief.history' || n.key === 'speech.counts')) {
      const nowIso = new Date().toISOString();
      for (const [k, value] of Object.entries(learnCurve(merged))) {
        const entry = { value, evidence_count: 0, updated: nowIso };
        props[`profile.${k}`] = entry; merged[`profile.${k}`] = entry;
      }
    }
    // Each line of the note has its source: what Suzi sent for that key, kept as she sent it (the latest
    // value replaces the earlier one), so the note's trail says where every line came from.
    const { removeSource } = await import('../wiki/wikiStore');
    const keySource = (key: string) => sourceId(clientNumber, userId, 'record', `profile:${key}`);
    for (const n of clean) {
      if (forgotten(n.value)) { await removeSource(writer, keySource(n.key)).catch(() => undefined); continue; }
      if (isPersonalKey(n.key)) continue; // T55: no text of a personal matter outside the note's own properties
      if ('state' in n) { await removeSource(writer, keySource(n.key)).catch(() => undefined); continue; } // T70: heard once is not a fact yet, so no source and no line
      const at = new Date(n.updated);
      await saveSource({
        clientNumber, userId, kind: 'record', externalId: `profile:${n.key}`, title: gate.from === 'settings' ? `His Settings: ${n.key}` : `Suzi learned: ${n.key}`,
        occurredAt: Number.isNaN(at.getTime()) ? new Date() : at, asOf: new Date(),
        body: typeof n.value === 'string' ? n.value : JSON.stringify(n.value),
        details: { type: 'profile', key: n.key, evidence_count: n.evidence_count, updated: n.updated, device_id: gate.deviceId ?? null },
      });
    }
    const keys = Object.keys(merged).filter((k) => k.startsWith('profile.')).sort();
    const shown = keys.filter((k) => !isRawKey(k.slice(8)) && !isHeardOnce(merged[k]));
    const lineOf = (k: string) => { const v: any = merged[k]; const val = typeof v?.value === 'string' ? v.value : JSON.stringify(v?.value); return isSettingKey(k.slice(8)) ? `- **${k.slice(8)}**: ${val}` : `- **${k.slice(8)}**: ${val} (seen ${v?.evidence_count ?? 0} times)`; };
    // Founder 3 Dec 2026: what he set himself (Settings) is shown apart from what was learned about him.
    const settingLines = shown.filter((k) => isSettingKey(k.slice(8))).map(lineOf);
    const learnedLines = shown.filter((k) => !isSettingKey(k.slice(8))).map(lineOf);
    const lines = [...(settingLines.length ? ['## Settings (set by him)', '', ...settingLines, ''] : []), ...(learnedLines.length ? ['## Learned', '', ...learnedLines] : [])];
    // Only sources the Wiki holds are cited (a key learned before sources were kept has none yet).
    const { sourcesHeld } = await import('../wiki/wikiSources');
    const heldMap = await sourcesHeld(clientNumber, userId, keys.map((k) => keySource(k.slice(8)))).catch(() => new Map<string, unknown>());
    const held = [...heldMap.keys()].map((id) => ({ id }));
    await writeNote({
      clientNumber, userId, type: 'person', title, scope: 'user', actor: gate.from === 'settings' ? 'user:settings' : 'suzi',
      body: [`What Suzi has learned about how ${name} likes to work (W-1, his own; never shared).`, '', ...lines].join('\n'),
      properties: props, ids: [`profile:user:${userId}`], sourceIds: held.map((h) => h.id),
    });
    return { ok: true, item: { title, keys: clean.map((n) => n.key) } };
  }

  if (op === 'device.report') {
    const report = { settings: a.settings ?? {}, audit: Array.isArray(a.audit) ? a.audit : [], usage: a.usage ?? {} };
    if (JSON.stringify(report).length > MAX_REPORT_BYTES) return fail('too_big', 'at most 256 KB');
    const day = new Date().toISOString().slice(0, 10);
    const device = String(gate.deviceId ?? 'unknown').slice(0, 60);
    try {
      await saveSource({
        clientNumber, userId, kind: 'record', externalId: `device-report:${device}:${day}`, title: `Suzi device report, ${day}`, occurredAt: new Date(),
        body: `Suzi device ${device}, ${day}: ${report.audit.length} audit entries.`,
        details: { type: 'device_report', device_id: device, day, ...report },
      });
    } catch (e) {
      // Client Owned Data: the Wiki's door refuses; the report is not kept, and Suzi is told so.
      if (e instanceof ExternalKnowledgeRefused) return { ok: true, item: { day, stored: false } };
      throw e;
    }
    void writer;
    return { ok: true, item: { day, stored: true } };
  }
  return fail('unknown_op');
}
