/**
 * Day contract, Phase 1 — POST /suzi/gateway/act: the one way Suzi writes to Nexeo.
 *
 *   {op, args, idempotency_key, confirmed_by_user, voice_score} → {ok, audit_id, item}
 *
 * Every call:
 *   - is IDEMPOTENT per (tenant, user, idempotency_key). The key is claimed by inserting a
 *     suzi_act_log row BEFORE the work, so two racing retries cannot both run: the second gets
 *     the first's stored answer, or 409 while it is still running. The same key with different
 *     arguments is refused rather than answered with someone else's result;
 *   - is PERMISSION-CHECKED: the op works only on the user's own items (`applyFollowUp` looks the
 *     item up by tenant AND user);
 *   - is AUDITED: the suzi_act_log row is the audit entry (its id is the `audit_id`), and a line
 *     also goes to audit_logs with the rest of the system's actions, including refusals.
 *
 * Ops: task.update (done / cancel / move / not_yet / note / reopen / assign / forward), task.create, email.delegate
 * (F-2, suziDelegate.ts), whatsapp.to_user, the
 * email session (suziEmail.ts; a signed send for a user on the switch is really sent, suziSend.ts), and
 * build control's gap.report / gap.approve (suziGaps.ts, link T28), and the computer operator's operator.report /
 * operator.permission (suziOperator.ts, link T41).
 */
import crypto from 'crypto';
import prisma from '../../db/prisma';
import { audit } from '../auditLogService';
import { applyFollowUp } from './suziActions';
import { EMAIL_OPS, runEmailOp } from './suziEmail';
import { GAP_OPS, runGapOp } from './suziGaps';
import { emailDelegate, taskCreate, taskFollowup, taskForward, taskHelper } from './suziDelegate';
import { CALENDAR_OPS, runCalendarOp } from './suziCalendar';
import { MEETING_OPS, runMeetingOp } from './suziMeetings';
import { W1_OPS, runW1Op } from './suziW1';
import { DELEGATION_OPS, runDelegationOp } from './suziDelegations';
import { ruleRemove, ruleSet } from './suziEmailRules';
import { OPERATOR_OPS, runOperatorOp } from './suziOperator';
import { SPEECH_OPS, runSpeechOp } from './suziSpeech';
import { DEVICE_KEY_OPS, runDeviceKeyOp } from './suziDeviceKeys';
import { REMOTE_OPS, runRemoteOp } from './suziRemote';
import { PLACE_OPS, runPlaceOp } from './suziPlaces';
import { PERSONAL_OPS, runPersonalOp } from './suziPersonal';
import { MEMORY_OPS, runMemoryOp } from './memoryGate';

export const ACT_OPS = ['proposal.dismiss', 'item.advise', 'seen.update', 'advice.feedback', 'job.run_now', 'task.update', 'task.create', 'task.followup', 'email.delegate', 'rule.set', 'rule.remove', 'whatsapp.to_user', ...EMAIL_OPS, ...GAP_OPS, ...CALENDAR_OPS, ...MEETING_OPS, ...DELEGATION_OPS, ...W1_OPS, ...OPERATOR_OPS, ...SPEECH_OPS, ...REMOTE_OPS, ...PLACE_OPS, ...PERSONAL_OPS, ...MEMORY_OPS, ...DEVICE_KEY_OPS] as const;
const STALE_RUNNING_MS = 5 * 60_000;

export interface ActRequest {
  op: string;
  args: Record<string, unknown>;
  idempotency_key: string;
  confirmed_by_user?: boolean;
  voice_score?: number | null;
  /** click_confirm: how he said yes. 'click' counts only for CLICK_CONFIRM_OPS (founder 23 Nov). */
  confirmed_by?: string;
  timezone?: string;
  /** From the verified login on Suzi's server (Functional Charter, row 18). */
  device_id?: string | null;
  /** T22: set only by Suzi's server, after it checked the device's signature. The device can't send it. */
  signature_verified?: boolean;
}

export type ActResponse =
  | { status: 200; body: { ok: true; audit_id: string; item: unknown; replayed?: boolean } }
  | { status: 400 | 403 | 404 | 409; body: { ok: false; audit_id?: string; error: string; detail?: string; replayed?: boolean } };

/** T70: answers to recent memory offers, by idempotency key (10 minutes), so a resend is not a second hearing. */
const MEMORY_REPLAY_MS = 10 * 60_000;
const memoryReplies = new Map<string, { at: number; body: { ok: true; audit_id: string; item: unknown } }>();

const fingerprint = (op: string, args: unknown) =>
  crypto.createHash('sha256').update(`${op}\u0000${JSON.stringify(args ?? {})}`).digest('hex');

function statusOf(error: string): 400 | 403 | 404 | 409 {
  if (error === 'not_found') return 404;
  if (error === 'needs_confirmation' || error === 'not_allowed' || error === 'unsigned') return 403;
  if (error === 'rejected' || error === 'not_organizer' || error === 'rule_removed' || error === 'clash' || error === 'not_docked' || error === 'entry_exists' || error === 'no_key') return 409;
  return 400;
}

/**
 * click_confirm (founder 23 Nov 2026, 16:12 "make sure while using manual, then no voice send required"; 17:51 "it should
 * simply send email with showing content (not asking)"): on his own card, one click is his yes for these steps only.
 * Still required: Suzi's server verified the device's signature. Every other op keeps the voiced yes.
 */
export const CLICK_CONFIRM_OPS = ['task.followup', 'email.send', 'email.delegate', 'delegation.remove', 'calendar.update', 'calendar.cancel'] as const;
export function clickConfirmed(req: Pick<ActRequest, 'op' | 'confirmed_by' | 'signature_verified'>): boolean {
  return req.confirmed_by === 'click' && req.signature_verified === true && (CLICK_CONFIRM_OPS as readonly string[]).includes(req.op);
}

async function runOp(clientNumber: string, userId: number, reqIn: ActRequest): Promise<{ ok: true; item: unknown } | { ok: false; error: string; detail?: string }> {
  const click = clickConfirmed(reqIn);
  const req: ActRequest = click ? { ...reqIn, confirmed_by_user: true } : reqIn;
  const gate = { signatureVerified: req.signature_verified === true, voiceScore: typeof req.voice_score === 'number' ? req.voice_score : null, ...(click ? { click: true as const } : {}) };
  // F-2: create, forward (assign AND tell) and delegate an email. Telling goes through the send gate (suziDelegate).
  if (req.op === 'task.create') return taskCreate(clientNumber, userId, req.args ?? {}, req.confirmed_by_user === true, gate, req.timezone);
  if (req.op === 'email.delegate') return emailDelegate(clientNumber, userId, req.args ?? {}, req.confirmed_by_user === true, gate);
  if (req.op === 'rule.set') return ruleSet(clientNumber, userId, req.args ?? {}, req.confirmed_by_user === true);
  if (req.op === 'rule.remove') return ruleRemove(clientNumber, userId, req.args ?? {}, req.confirmed_by_user === true);
  if (req.op.startsWith('delegation.') || req.op.startsWith('instruction.')) return runDelegationOp(clientNumber, userId, req.op, req.args ?? {}, req.confirmed_by_user === true, gate);
  // W-1 (agreed 13 Nov): identity, profile and device reports go into the Wiki.
  if ((W1_OPS as readonly string[]).includes(req.op)) return runW1Op(clientNumber, userId, req.op, req.args ?? {}, req.confirmed_by_user === true, { ...gate, deviceId: req.device_id ?? null });
  // Link T41 (both AGREE 18 Nov): the computer operator's run reports and his two permissions.
  if (req.op.startsWith('operator.')) return runOperatorOp(clientNumber, userId, req.op, req.args ?? {}, req.confirmed_by_user === true);
  if (req.op.startsWith('meeting.')) return runMeetingOp(clientNumber, userId, req.op, req.args ?? {}, req.confirmed_by_user === true, gate, req.timezone);
  if (req.op.startsWith('calendar.')) return runCalendarOp(clientNumber, userId, req.op, req.args ?? {}, req.confirmed_by_user === true, gate);
  // T37: `action` is accepted as another name for `update` (Suzi's rename proposal used it).
  const upd = String(req.args?.update ?? req.args?.action ?? '');
  if (req.op === 'task.update' && upd === 'forward') return taskForward(clientNumber, userId, req.args ?? {}, req.confirmed_by_user === true, gate, req.timezone);
  // T33 P2-P3 (both AGREE 17 Nov): helpers and follow-ups.
  if (req.op === 'task.update' && (upd === 'helper_add' || upd === 'helper_remove')) return taskHelper(clientNumber, userId, { ...(req.args ?? {}), update: upd }, req.confirmed_by_user === true, gate, req.timezone);
  if (req.op === 'task.followup') return taskFollowup(clientNumber, userId, req.args ?? {}, req.confirmed_by_user === true, gate, req.timezone);
  if (req.op === 'seen.update') { // D-328 (T48): when he last looked, so situation.new means new to him. Internal.
    const t = Date.parse(String(req.args?.at ?? ''));
    const now = Date.now();
    const at = Number.isFinite(t) && t <= now + 60_000 && t > now - 30 * 86_400_000 ? new Date(Math.min(t, now)) : new Date(now);
    return { ok: true, item: { at: at.toISOString() } };
  }
  if (req.op === 'item.advise') { // T51: what to do with the item he opened, and how. Internal: it changes nothing.
    const { itemAdvise } = await import('./itemAdvice');
    return itemAdvise(clientNumber, userId, req.args ?? {});
  }
  if (req.op === 'advice.feedback') { // D-328 (T49 B2): internal, no signature
    const { adviceFeedback } = await import('./advisor');
    return adviceFeedback(clientNumber, userId, req.args ?? {});
  }
  if (req.op === 'job.run_now') { // D-330 (T50): internal, no signature (it reaches nobody by itself)
    const { runJobOp } = await import('./scheduledJobs');
    return runJobOp(clientNumber, userId, req.op, req.args ?? {}, { timezone: req.timezone });
  }
  if (req.op === 'proposal.dismiss') { // D-322: internal, no signature
    const { dismissProposal } = await import('./proposals');
    return dismissProposal(clientNumber, userId, req.args ?? {});
  }
  if (req.op === 'task.update') {
    const a = req.args ?? {};
    // D-322 (Suzi condition 2): Do it on a proposal carries proposal_id. A replay changes nothing; a task that changed
    // since answers proposal_stale; after it is done the proposal is closed.
    const proposalId = typeof a.proposal_id === 'string' ? a.proposal_id.trim() : '';
    const P = proposalId ? await import('./proposals') : null;
    if (P) {
      const item = await P.loadItem(clientNumber, userId, String(a.id ?? ''));
      if (!item) return { ok: false, error: 'not_found' };
      const verdict = P.checkProposal(item, proposalId, upd);
      if (verdict === 'stale') return { ok: false, error: 'proposal_stale', detail: 'that changed since, so nothing was done' };
      if (verdict === 'unknown') return { ok: false, error: 'not_found', detail: 'no such proposal on this task' };
      if (verdict === 'replay') {
        const { actionById } = await import('./suziActions');
        const now = await actionById(clientNumber, userId, item.id, req.timezone);
        return now ? { ok: true, item: now } : { ok: false, error: 'not_found' };
      }
    }
    const r = await applyFollowUp(clientNumber, userId, {
      actionId: String(a.id ?? ''),
      update: upd,
      title: typeof a.title === 'string' ? a.title : undefined,
      context: typeof a.context === 'string' ? a.context : undefined,
      due: typeof a.due === 'string' ? a.due : undefined,
      note: typeof a.note === 'string' ? a.note : undefined,
      personId: typeof a.person_id === 'string' ? a.person_id : undefined,
      timezone: req.timezone,
    });
    if (r.ok && P) await P.markDone(String(a.id ?? ''), proposalId).catch(() => undefined);
    return r.ok ? { ok: true, item: r.action } : { ok: false, error: r.error, detail: r.detail };
  }
  // Founder, 5 Nov: online, Suzi sends through Nexeo. Row 19: only to the user themself, so there is no `to` to give.
  if (req.op === 'whatsapp.to_user') {
    const text = typeof req.args?.text === 'string' ? req.args.text.trim().slice(0, 2000) : '';
    if (!text) return { ok: false, error: 'bad_text' };
    const { brainContactsUser } = await import('../notifications/brainOutboundService');
    const r = await brainContactsUser({ userId, clientNumber, kind: 'suzi_to_user', summary: text.slice(0, 120), body: text, urgency: 'normal' as any, bypassRateLimit: true });
    return r.sent ? { ok: true, item: { sent: true } } : { ok: false, error: 'rejected', detail: 'WhatsApp could not deliver it' };
  }
  if (req.op.startsWith('email.')) {
    return runEmailOp(clientNumber, userId, req.op, req.args ?? {}, req.confirmed_by_user === true, gate);
  }
  // Link T28: build control. Signed, voiced and confirmed, from his own device only (suziGaps.ts).
  if (req.op.startsWith('gap.')) {
    return runGapOp(clientNumber, userId, req.op, req.args ?? {}, {
      signatureVerified: req.signature_verified === true,
      voiceScore: typeof req.voice_score === 'number' ? req.voice_score : null,
      confirmed: req.confirmed_by_user === true,
      deviceId: req.device_id ?? null,
    });
  }
  return { ok: false, error: 'unknown_op' };
}

export async function act(clientNumber: string, userId: number, req: ActRequest): Promise<ActResponse> {
  if (!(ACT_OPS as readonly string[]).includes(req.op)) return { status: 400, body: { ok: false, error: 'unknown_op' } };
  const key = typeof req.idempotency_key === 'string' ? req.idempotency_key.trim() : '';
  if (!key || key.length > 200) return { status: 400, body: { ok: false, error: 'bad_idempotency_key' } };

  // Link T61 Remote view: device.state comes every 60 s and remote.check before each relayed frame, so none of the
  // four enter suzi_act_log; the audit line is written for a session start/stop and a dock change only.
  if ((REMOTE_OPS as readonly string[]).includes(req.op)) {
    const out = await runRemoteOp(clientNumber, userId, req.op, req.args ?? {}, {
      signatureVerified: req.signature_verified === true, deviceId: req.device_id ?? null,
    });
    const auditId = `remote-${crypto.randomUUID()}`;
    const changed = req.op === 'device.state' && out.ok && (out.item as any)?.changed === true;
    if (req.op === 'remote.start' || req.op === 'remote.stop' || changed || (!out.ok && req.op !== 'remote.check')) {
      await audit({
        clientNumber, actorId: userId, actorKind: 'user', action: `suzi.act.${req.op}`, subjectType: 'remote_view',
        subjectId: out.ok ? String((out.item as any)?.grant_id ?? req.args?.grant_id ?? '') || null : null,
        result: out.ok ? 'success' : 'failure',
        details: { audit_id: auditId, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true,
          ...(req.op === 'device.state' ? { dock: req.args?.dock ?? null } : {}),
          ...(req.op === 'remote.start' ? { target_device_id: req.args?.target_device_id ?? null } : {}),
          ...(out.ok ? {} : { error: out.error }) },
      });
    }
    if (out.ok) return { status: 200, body: { ok: true, audit_id: auditId, item: out.item } };
    return { status: statusOf(out.error), body: { ok: false, audit_id: auditId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
  }

  // Link T71 (both AGREE 3 Dec): the device key ops never enter suzi_act_log, which keeps args and answers: they carry
  // the client's speech keys and the sealed AI key. The audit line names the op, the device and the outcome only.
  if ((DEVICE_KEY_OPS as readonly string[]).includes(req.op)) {
    const out = await runDeviceKeyOp(clientNumber, userId, req.op, req.args ?? {}, {
      signatureVerified: req.signature_verified === true, deviceId: req.device_id ?? null,
    });
    const auditId = `devkey-${crypto.randomUUID()}`;
    if (req.op !== 'device.keys' && !(req.op === 'device.secret.get' && !out.ok && out.error === 'not_found')) {
      await audit({
        clientNumber, actorId: userId, actorKind: 'user', action: `suzi.act.${req.op}`, subjectType: 'device_key',
        subjectId: req.op === 'device.secret.put' ? String(req.args?.device_id ?? '').slice(0, 100) || null : req.device_id ?? null,
        result: out.ok ? 'success' : 'failure',
        details: { audit_id: auditId, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true,
          ...(req.op === 'device.config' && out.ok ? { source: (out.item as any)?.source ?? null } : {}),
          ...(out.ok ? {} : { error: out.error }) },
      });
    }
    if (out.ok) return { status: 200, body: { ok: true, audit_id: auditId, item: out.item } };
    return { status: statusOf(out.error), body: { ok: false, audit_id: auditId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
  }

  // Link T57 (both AGREE 28 Nov): speech ops never enter suzi_act_log, which keeps args and answers: they carry audio
  // and a bearer pass. speech.used is made safe to resend by its own record (keyed on idempotency_key). Counts only.
  if ((SPEECH_OPS as readonly string[]).includes(req.op)) {
    const out = await runSpeechOp(clientNumber, userId, req.op, req.args ?? {}, {
      signatureVerified: req.signature_verified === true, deviceId: req.device_id ?? null, idempotencyKey: key, timezone: req.timezone,
    });
    const auditId = `speech-${crypto.randomUUID()}`;
    await audit({
      clientNumber, actorId: userId, actorKind: 'user', action: `suzi.act.${req.op}`, subjectType: 'speech', subjectId: null,
      result: out.ok ? 'success' : 'failure',
      details: { audit_id: auditId, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true,
        ...(req.op === 'speech.used' ? { seconds: Number(req.args?.seconds) || 0, requests: Number(req.args?.requests) || 0, chars: Number(req.args?.chars) || 0 } : {}),
        ...(out.ok ? {} : { error: out.error }) },
    });
    if (out.ok) return { status: 200, body: { ok: true, audit_id: auditId, item: out.item } };
    return { status: statusOf(out.error), body: { ok: false, audit_id: auditId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
  }

  // Link T63 (both AGREE 29 Nov): places are one Wiki record each, so a place.put is safe to resend by its place_id
  // (derived from idempotency_key when none is sent). Audit on put and remove (never the text); list writes nothing.
  if ((PLACE_OPS as readonly string[]).includes(req.op)) {
    const out = await runPlaceOp(clientNumber, userId, req.op, req.args ?? {}, {
      signatureVerified: req.signature_verified === true, deviceId: req.device_id ?? null, idempotencyKey: key,
    });
    const auditId = `place-${crypto.randomUUID()}`;
    if (req.op !== 'place.list' || !out.ok) {
      await audit({
        clientNumber, actorId: userId, actorKind: 'user', action: `suzi.act.${req.op}`, subjectType: 'place',
        subjectId: out.ok ? String((out.item as any)?.place_id ?? req.args?.place_id ?? '') || null : null,
        result: out.ok ? 'success' : 'failure',
        details: { audit_id: auditId, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true,
          ...(out.ok ? {} : { error: out.error }) },
      });
    }
    if (out.ok) return { status: 200, body: { ok: true, audit_id: auditId, item: out.item } };
    return { status: statusOf(out.error), body: { ok: false, audit_id: auditId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
  }

  // Link T64 personal wiki (both AGREE 29 Nov): his own life, private to him. Never in suzi_act_log (it would copy his
  // words into a second table); put, remove and forget are audited without any text; get and list write nothing.
  if ((PERSONAL_OPS as readonly string[]).includes(req.op)) {
    const out = await runPersonalOp(clientNumber, userId, req.op, req.args ?? {}, {
      signatureVerified: req.signature_verified === true, deviceId: req.device_id ?? null, idempotencyKey: key,
    });
    const auditId = `personal-${crypto.randomUUID()}`;
    if (!(out.ok && (req.op === 'personal.get' || req.op === 'personal.list'))) {
      await audit({
        clientNumber, actorId: userId, actorKind: 'user', action: `suzi.act.${req.op}`, subjectType: 'personal_entry',
        subjectId: out.ok ? String((out.item as any)?.entry_id ?? (typeof req.args?.entry_id === 'string' ? req.args.entry_id : '')) || null : null,
        result: out.ok ? 'success' : 'failure',
        details: { audit_id: auditId, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true,
          ...(req.op === 'personal.forget' && out.ok ? { removed: (out.item as any)?.removed ?? 0 } : {}),
          ...(out.ok ? {} : { error: out.error }) },
      });
    }
    if (out.ok) return { status: 200, body: { ok: true, audit_id: auditId, item: out.item } };
    return { status: statusOf(out.error), body: { ok: false, audit_id: auditId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
  }

  // Link T70 memory gate (founder 3 Dec; NLC AGREE): what is remembered about him passes one gate. Like the personal
  // wiki it is never in suzi_act_log (his words would be copied there); the audit line carries the outcome, never text.
  if ((MEMORY_OPS as readonly string[]).includes(req.op)) {
    const g = { signatureVerified: req.signature_verified === true, deviceId: req.device_id ?? null };
    let puts = 0;
    // A resend of the same offer must not count as hearing it twice (that would confirm it): answer it from memory.
    const seenKey = `${clientNumber}:${userId}:${key}`;
    const again = memoryReplies.get(seenKey);
    if (again && Date.now() - again.at < MEMORY_REPLAY_MS) return { status: 200, body: { ...again.body, replayed: true } };
    const out = await runMemoryOp(clientNumber, userId, req.op, req.args ?? {}, g, {
      personal: (op, args) => runPersonalOp(clientNumber, userId, op, args, { ...g, idempotencyKey: `${key}:${op === 'personal.put' ? (puts += 1) : 0}` }),
    });
    const auditId = `memory-${crypto.randomUUID()}`;
    await audit({
      clientNumber, actorId: userId, actorKind: 'user', action: `suzi.act.${req.op}`, subjectType: 'memory',
      subjectId: out.ok ? String((out.item as any)?.id ?? '') || null : null, result: out.ok ? 'success' : 'failure',
      details: { audit_id: auditId, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true,
        ...(out.ok ? { outcome: (out.item as any)?.outcome ?? null, shelf: (out.item as any)?.shelf ?? null } : { error: out.error }) },
    });
    if (out.ok) {
      const body = { ok: true as const, audit_id: auditId, item: out.item };
      memoryReplies.set(seenKey, { at: Date.now(), body });
      if (memoryReplies.size > 500) for (const [k, v] of memoryReplies) if (Date.now() - v.at >= MEMORY_REPLAY_MS) memoryReplies.delete(k);
      return { status: 200, body };
    }
    return { status: statusOf(out.error), body: { ok: false, audit_id: auditId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
  }

  const fp = fingerprint(req.op, req.args);
  let logId: string;
  try {
    const row = await prisma.suziActLog.create({
      data: {
        clientNumber, userId, op: req.op, idempotencyKey: key, argsHash: fp, args: (req.args ?? {}) as any,
        confirmedByUser: req.confirmed_by_user === true || clickConfirmed(req), // click_confirm: a card click is logged as his yes, with no voice_score
        voiceScore: typeof req.voice_score === 'number' ? req.voice_score : null,
        deviceId: req.device_id ? String(req.device_id).slice(0, 60) : null,
      },
      select: { id: true },
    });
    logId = row.id;
  } catch (e: any) {
    if (e?.code !== 'P2002') throw e;
    const prior = await prisma.suziActLog.findUnique({ where: { clientNumber_userId_idempotencyKey: { clientNumber, userId, idempotencyKey: key } } });
    if (!prior) return { status: 409, body: { ok: false, error: 'in_progress' } };
    if (prior.argsHash !== fp) return { status: 409, body: { ok: false, audit_id: prior.id, error: 'idempotency_key_reused' } };
    if (prior.status === 'running') {
      const stale = Date.now() - prior.createdAt.getTime() > STALE_RUNNING_MS;
      return { status: 409, body: { ok: false, audit_id: prior.id, error: stale ? 'stale_retry_with_new_key' : 'in_progress' } };
    }
    const stored: any = prior.result ?? {};
    if (prior.status === 'ok') return { status: 200, body: { ok: true, audit_id: prior.id, item: stored.item, replayed: true } };
    return { status: statusOf(String(stored.error)), body: { ok: false, audit_id: prior.id, error: String(stored.error), ...(stored.detail ? { detail: stored.detail } : {}), replayed: true } };
  }

  let out: Awaited<ReturnType<typeof runOp>>;
  try {
    out = await runOp(clientNumber, userId, req);
  } catch (e: any) {
    out = { ok: false, error: 'rejected', detail: String(e?.message ?? 'failed').slice(0, 200) };
  }
  await prisma.suziActLog.update({
    where: { id: logId },
    data: { status: out.ok ? 'ok' : 'failed', result: out as any, finishedAt: new Date() },
  }).catch(() => {});
  await audit({
    clientNumber, actorId: userId, actorKind: 'user',
    action: `suzi.act.${req.op}`,
    subjectType: req.op.startsWith('email.') ? 'email' : req.op.startsWith('calendar.') ? 'calendar_event' : req.op.startsWith('rule.') ? 'user_action_rule' : req.op.startsWith('gap.') ? 'suzi_gap' : req.op.startsWith('meeting.') ? 'meeting_record' : req.op.startsWith('delegation.') ? 'delegation_matrix' : req.op.startsWith('instruction.') ? 'instruction' : 'open_item',
    subjectId: typeof req.args?.id === 'string' ? req.args.id : typeof req.args?.draft_id === 'string' ? req.args.draft_id : typeof req.args?.thread_id === 'string' ? req.args.thread_id : typeof req.args?.event_id === 'string' ? req.args.event_id : typeof req.args?.meeting_id === 'string' ? req.args.meeting_id : null,
    result: out.ok ? 'success' : 'failure',
    details: { audit_id: logId, update: req.args?.update, confirmed_by_user: req.confirmed_by_user === true, voice_score: req.voice_score ?? null, device_id: req.device_id ?? null, signature_verified: req.signature_verified === true, ...(out.ok ? {} : { error: out.error }) },
  });
  if (out.ok) return { status: 200, body: { ok: true, audit_id: logId, item: out.item } };
  return { status: statusOf(out.error), body: { ok: false, audit_id: logId, error: out.error, ...(out.detail ? { detail: out.detail } : {}) } };
}
