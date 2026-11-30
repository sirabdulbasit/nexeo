/**
 * DEF-385 (CL-063) — the Action Center for Suzi. Suzi's server reads a user's pending
 * actions and records their answers to follow-ups ("done", "move it to Friday",
 * "cancel it", "not yet"), so Suzi can drop its sample data.
 *
 *   listPendingActions  the user's open actions (not emails), most urgent first
 *   applyFollowUp       done / move / not_yet → recordActionLifecycleReply (the one path for the
 *                       owner's own answer: his done is the approval, DEF-281); cancel →
 *                       changeStatus CANCELLED. Both go through the transition matrix and
 *                       ItemStatusHistory.
 *                       reopen (link T21, R1) → TRIAGED from finished or cancelled, owner only;
 *                       assign (link T21, D1) → DELEGATED to one of the user's own people.
 *                       Assign records only: it tells nobody (founder's call), and leaves
 *                       `delegation_emailed_at` empty so no chaser treats the person as told.
 *
 * Only the user's OWN items: an id from another user or tenant is "not found", never touched.
 * Facts only, no wording: Suzi's model says the one-sentence confirmation.
 */
import { packProposals, type PackProposal } from './proposals';
import prisma from '../../db/prisma';
import { changeStatus, delegateItem } from '../openItemsService';
import { recordActionLifecycleReply } from '../openItems/actionLifecycleService';
import { localDate, safeTimezone } from './dayBriefFacts';
import { toZonedIso } from './zonedTime';
import { personById } from './suziPeople';
import { changedAt, statusRowsFor, HISTORY_SELECT, type StatusRow } from './taskHistory';
import { actionSources, type ActionSource } from './actionSource';
import { packHelpers, taskReplies, trailPush, type TrailEntry } from './suziTaskTrail';
import { packChase, type PackChase } from './chase';

const OPEN = ['NEW', 'TRIAGED', 'IN_PROGRESS', 'WAITING_INFO', 'DELEGATED'];
const PRIORITY_RANK: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/** `updated_at` moves on every write, Nexeo's bookkeeping included; `changed_at` only on a real change (T25, DEF-406). */
export interface SuziAction { proposals?: PackProposal[]; id: string; title: string; owner: string; priority: string; status: string; due: string | null; overdue: boolean; updated_at: string | null; changed_at: string | null; source?: ActionSource;
  /** T35 (a) (both AGREE 17 Nov): the note to the person a task was forwarded to. */
  told?: 'pending' | 'sent' | 'drafted' | 'failed'; told_draft_id?: string;
  /** D-324 (Suzi 26 Nov 09:59): the task's one-line description, so the card shows it and Edit starts from it. */
  context?: string;
  /** Suzi 25 Nov 15:17: the newest history entry, so a card needs no task-history call. */
  last_update?: { change: string; who: string; at: string };
  /** T33 P2 (both AGREE 17 Nov): the other people responsible; the lead owner is `owner`. */
  helpers?: Array<{ person_id: string; name: string; note?: string; told?: string; told_draft_id?: string }>;
  /** T53: the follow-up Nexeo sent the task's people one day before the deadline, and how they answered. */
  chase?: PackChase }

const ITEM_SELECT = { id: true, title: true, priority: true, status: true, dueDate: true, updatedAt: true, sourceFeed: true, sourceRef: true, sourceFeedEventId: true, delegateeEmail: true, ...HISTORY_SELECT } as const;

/** An open item as Suzi sees it. `owner` is the delegate when delegated, else 'me'. */
function toSuziAction(r: any, tz: string, today: string, userId: number, status: StatusRow[] = [], replies: TrailEntry[] = []): SuziAction {
  const due = r.dueDate ? localDate(r.dueDate, tz) : null;
  const changed = r.createdAt !== undefined ? changedAt(r, status, userId, replies) : null;
  const helpers = packHelpers(r.metadata, replies);
  return {
    id: r.id, title: String(r.title ?? '').slice(0, 200), owner: r.delegateeName || 'me',
    priority: r.priority ?? '', status: r.status ?? '', due, overdue: !!due && due < today,
    updated_at: r.updatedAt ? toZonedIso(r.updatedAt, tz) : null,
    changed_at: changed ? toZonedIso(changed, tz) : null,
    ...contextOf(r.metadata),
    ...toldOf(r.metadata),
    ...lastUpdateOf(r.metadata, tz),
    ...(helpers.length ? { helpers } : {}),
    ...proposalsOf(r),
    ...packChase(r.metadata),
  };
}

/** D-324: metadata.context (one line, at most 300), or nothing. */
function contextOf(meta: any): { context?: string } {
  const c = typeof meta?.context === 'string' ? meta.context.trim() : '';
  return c ? { context: c.slice(0, 300) } : {};
}

/** D-322 (T47): what the assistant step suggests for this task, shown with Do it / Dismiss. */
function proposalsOf(r: any): { proposals?: PackProposal[] } {
  const p = packProposals(String(r.id), String(r.status ?? ''), r.metadata);
  return p.length ? { proposals: p } : {};
}

/** Newest entry of the task's trail (metadata.suziTrail), or nothing. */
function lastUpdateOf(meta: any, tz: string): { last_update?: SuziAction['last_update'] } {
  const t = Array.isArray(meta?.suziTrail) ? meta.suziTrail : [];
  let best: any = null;
  for (const e of t) if (e?.at && e?.change && (!best || String(e.at) > String(best.at))) best = e;
  if (!best) return {};
  const d = new Date(best.at);
  return { last_update: { change: String(best.change).slice(0, 160), who: String(best.who ?? '').slice(0, 80), at: isNaN(d.getTime()) ? String(best.at) : toZonedIso(d, tz) } };
}

/** T35 (a): metadata.suziTold {state, draft_id?} → the action's told / told_draft_id. */
function toldOf(meta: any): { told?: SuziAction['told']; told_draft_id?: string } {
  const t = meta?.suziTold;
  if (!t || !['pending', 'sent', 'drafted', 'failed'].includes(t.state)) return {};
  return { told: t.state, ...(t.state === 'drafted' && t.draft_id ? { told_draft_id: String(t.draft_id) } : {}) };
}

export async function listPendingActions(clientNumber: string, userId: number, opts: { limit?: number; timezone?: string; now?: Date } = {}): Promise<{ total: number; overdue: number; actions: SuziAction[] }> {
  const tz = safeTimezone(opts.timezone);
  const today = localDate(opts.now ?? new Date(), tz);
  const rows = await prisma.openItem.findMany({
    where: { clientNumber, userId, status: { in: OPEN }, NOT: { type: 'email' } } as any,
    select: { ...ITEM_SELECT, metadata: true } as any,
    take: 500,
  }).then(async (all: any[]) => { const { isWatchOnly } = await import('../openItems/brainOwnership'); return all.filter((r) => !isWatchOnly(r)); }); // CL-092 (Suzi Master: no objection, 13 Nov 18:39)
  // A status history that can't be read leaves changed_at to the other records, never to updated_at.
  const status = await statusRowsFor(clientNumber, userId, rows.map((r) => r.id)).catch(() => new Map<string, StatusRow[]>());
  // F-2.5a: where each came from. A read that fails leaves `source` out, never the action.
  const sources = await actionSources(clientNumber, userId, rows as any[], tz).catch(() => new Map<string, ActionSource>());
  // T33 P4: replies on a task's threads are real changes (changed_at). A read that fails leaves them out.
  const replies = await taskReplies(clientNumber, userId, rows as any[]).catch(() => new Map<string, TrailEntry[]>());
  const actions = rows.map((r) => { const a = toSuziAction(r, tz, today, userId, status.get(r.id), replies.get(r.id)); const src = sources.get(r.id); if (src) a.source = src; return a; }).sort((a, b) => (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) || (a.due ?? '9999').localeCompare(b.due ?? '9999'));
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 500);
  return { total: actions.length, overdue: actions.filter((a) => a.overdue).length, actions: actions.slice(0, limit) };
}

export type FollowUp = 'done' | 'cancel' | 'move' | 'not_yet' | 'note' | 'reopen' | 'assign' | 'rename' | 'describe' | 'take_back';
export const FOLLOW_UPS: readonly FollowUp[] = ['done', 'cancel', 'move', 'not_yet', 'note', 'reopen', 'assign', 'rename', 'describe', 'take_back'];

/** Back to the open list from these (R1). CANCELLED → TRIAGED was already there; CLOSED → TRIAGED came with R1. */
const REOPENABLE = ['CLOSED', 'CANCELLED'];
/** The way to DELEGATED from each open state, through the matrix only (D1). */
const BEFORE_DELEGATING: Record<string, string | null> = { TRIAGED: null, IN_PROGRESS: null, NEW: 'TRIAGED', SNOOZED: 'TRIAGED', WAITING_INFO: 'IN_PROGRESS', DELEGATED: 'IN_PROGRESS' };

export type FollowUpResult =
  | { ok: true; update: FollowUp; action: SuziAction }
  | { ok: false; error: 'not_found' | 'bad_update' | 'bad_date' | 'bad_state' | 'no_email' | 'rejected'; detail?: string };

export async function applyFollowUp(
  clientNumber: string, userId: number,
  p: { actionId: string; update: string; due?: string; note?: string; personId?: string; title?: string; context?: string; timezone?: string },
): Promise<FollowUpResult> {
  const update = p.update as FollowUp;
  if (!FOLLOW_UPS.includes(update)) return { ok: false, error: 'bad_update' };
  const item = await prisma.openItem.findFirst({ where: { id: p.actionId, clientNumber, userId }, select: { id: true, notes: true, status: true, title: true, delegateeName: true, delegateeEmail: true, metadata: true } as any }) as any;
  if (!item) return { ok: false, error: 'not_found' };
  const status = String(item.status ?? '').toUpperCase();
  if (update === 'reopen' && !REOPENABLE.includes(status)) return { ok: false, error: 'bad_state', detail: 'it is already open' };
  if (update !== 'reopen' && update !== 'note' && REOPENABLE.includes(status)) return { ok: false, error: 'bad_state', detail: 'it is finished or cancelled; reopen it first' };
  if (update === 'take_back' && status !== 'DELEGATED' && !item.delegateeName && !item.delegateeEmail) return { ok: false, error: 'bad_state', detail: 'it is already yours' };
  let person: Awaited<ReturnType<typeof personById>> = null;
  if (update === 'assign') {
    if (!(status in BEFORE_DELEGATING)) return { ok: false, error: 'bad_state', detail: `it can't be delegated from ${status}` };
    person = await personById(clientNumber, userId, String(p.personId ?? ''));
    if (!person) return { ok: false, error: 'not_found', detail: 'no such person' };
    if (!person.email) return { ok: false, error: 'no_email', detail: 'a delegated task needs the person\'s email on record' };
  }
  if (update === 'note' && !String(p.note ?? '').trim()) return { ok: false, error: 'bad_update', detail: 'note text is required' };
  const newTitle = String(p.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (update === 'rename' && !newTitle) return { ok: false, error: 'bad_update', detail: 'title is required' };
  // D-324: an empty description clears it; longer than 300 is cut, as on the card.
  const newContext = String(p.context ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (update === 'describe' && typeof p.context !== 'string') return { ok: false, error: 'bad_update', detail: 'context is required' };
  const said = `Suzi follow-up from the owner: ${update}${p.due ? ` → ${p.due}` : ''}${p.note ? ` (${String(p.note).slice(0, 300)})` : ''}`;
  let dueDate: Date | null = null;
  if (update === 'move') {
    if (!p.due || !/^\d{4}-\d{2}-\d{2}$/.test(p.due) || isNaN(Date.parse(`${p.due}T12:00:00Z`))) return { ok: false, error: 'bad_date' };
    dueDate = new Date(`${p.due}T12:00:00Z`);
  }
  const actor = `user:${userId}`;
  try {
    if (update === 'take_back') {
      // T33 (both AGREE 18 Nov 15:05): his own again. DELEGATED → IN_PROGRESS through the matrix ("Owner pulled it
      // back"); the delegate, the told stamps and the watch are cleared, so no chaser follows the person up any more.
      const from = String(item.delegateeName || item.delegateeEmail || 'the person it was with');
      if (status === 'DELEGATED') await changeStatus(item.id, clientNumber, 'IN_PROGRESS' as any, 'The owner took it back through Suzi', actor);
      await prisma.openItem.update({ where: { id: item.id }, data: { delegateeId: null, delegateeName: null, delegateeEmail: null, delegationEmailedAt: null, delegationEmailMessageId: null } as any });
      await prisma.$executeRawUnsafe(`UPDATE open_items SET metadata = COALESCE(metadata, '{}'::jsonb) - 'watch' - 'suziTold' WHERE id = $1`, item.id);
      await trailPush(item.id, { who: 'you, through Suzi', change: `Taken back from ${from}`.slice(0, 160) });
    } else if (update === 'rename') {
      // T37 (both AGREE 18 Nov): his own tasks only (the query above), kept in the trail with the old and new title.
      const old = String(item.title ?? '');
      if (old !== newTitle) {
        await prisma.openItem.update({ where: { id: item.id }, data: { title: newTitle } });
        await trailPush(item.id, { who: 'you, through Suzi', change: 'Renamed', note: `${old.slice(0, 140)} → ${newTitle.slice(0, 140)}` });
      }
    } else if (update === 'describe') {
      // D-324 (Suzi 26 Nov 09:59, Nexeo AGREE T49): his own tasks only, old and new text kept in the history.
      const old = typeof item.metadata?.context === 'string' ? item.metadata.context : '';
      if (old !== newContext) {
        await prisma.$executeRawUnsafe(
          `UPDATE open_items SET metadata = CASE WHEN $2 = '' THEN COALESCE(metadata, '{}'::jsonb) - 'context' ELSE jsonb_set(COALESCE(metadata, '{}'::jsonb), '{context}', to_jsonb($2::text)) END WHERE id = $1`,
          item.id, newContext,
        );
        await trailPush(item.id, { who: 'you, through Suzi', change: 'Description changed', note: `${(old || '(none)').slice(0, 140)} → ${(newContext || '(none)').slice(0, 140)}` });
      }
    } else if (update === 'reopen') {
      await changeStatus(item.id, clientNumber, 'TRIAGED' as any, 'The owner reopened it through Suzi', actor);
    } else if (update === 'assign') {
      const step = BEFORE_DELEGATING[status];
      if (step) await changeStatus(item.id, clientNumber, step as any, `Delegating to ${person!.name}`, actor);
      await delegateItem(item.id, clientNumber, null, person!.name, person!.email, 'The owner delegated it through Suzi', actor);
    } else if (update === 'cancel') {
      await changeStatus(item.id, clientNumber, 'CANCELLED' as any, said, actor);
    } else if (update === 'note') {
      // A note changes nothing about the item's state or its follow-up clock.
      const notes = Array.isArray(item.notes) ? [...(item.notes as unknown[])] : [];
      notes.push({ text: String(p.note).slice(0, 2000), at: new Date().toISOString(), by: `user:${userId}`, source: 'suzi' });
      await prisma.openItem.update({ where: { id: item.id }, data: { notes: notes as any } });
    } else {
      // One implementation of "the owner's own answer" (DEF-281): his "done" IS the approval
      // and is recorded as such; a new date moves the deadline and the follow-up; "not yet"
      // is kept as a response. The interpretation is given, never guessed by a model.
      const r = await recordActionLifecycleReply({
        openItemId: item.id, clientNumber, body: said, source: 'user', sourceId: 'suzi',
        interpretation: {
          outcome: update === 'done' ? 'completed' : 'in_progress',
          summary: said,
          newDeadline: dueDate,
          delayReason: update === 'not_yet' ? (p.note ? String(p.note).slice(0, 300) : 'not yet') : null,
          completionEvidence: update === 'done' ? 'The owner told Suzi it is done' : null,
          needsUserIntervention: false,
          confidence: 1,
        },
      });
      if (!r.handled) return { ok: false, error: 'not_found' };
      if (update === 'done' && !r.closed) return { ok: false, error: 'rejected', detail: r.closeBlocked ?? 'the close was refused' };
    }
  } catch (e: any) {
    return { ok: false, error: 'rejected', detail: String(e?.message ?? 'rejected').slice(0, 200) };
  }
  const after = await prisma.openItem.findFirst({ where: { id: item.id, clientNumber, userId }, select: ITEM_SELECT });
  const afterStatus = await statusRowsFor(clientNumber, userId, [item.id]).catch(() => new Map<string, StatusRow[]>());
  const tz = safeTimezone(p.timezone);
  const action = toSuziAction(after ?? { id: item.id }, tz, localDate(new Date(), tz), userId, afterStatus.get(item.id));
  if (after) { const src = (await actionSources(clientNumber, userId, [after as any], tz).catch(() => null))?.get(item.id); if (src) action.source = src; }
  return { ok: true, update, action };
}

/** One of his tasks as Suzi reads it (the same shape as a follow-up's answer). Null when it is not his. */
export async function actionById(clientNumber: string, userId: number, id: string, timezone?: string): Promise<SuziAction | null> {
  const r = await prisma.openItem.findFirst({ where: { id, clientNumber, userId }, select: ITEM_SELECT });
  if (!r) return null;
  const st = await statusRowsFor(clientNumber, userId, [id]).catch(() => new Map<string, StatusRow[]>());
  const tz = safeTimezone(timezone);
  return toSuziAction(r, tz, localDate(new Date(), tz), userId, st.get(id));
}
