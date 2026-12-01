/**
 * T66 (founder 1 Dec 2026, both AGREE 13:10): "since approval required on email, it should be shown along the email with
 * Approve/Decline/Ask detail; whenever action taken it is replied through email."
 *
 * An approval request put to him (leave, work from home, expense, purchase, access, sign-off) stays an EMAIL: no task
 * is made from it. Whether an email is one is a judgement (the model's), kept on its Wiki source as the mark
 *   kind 'meaning', key 'approval', value { approval: true, why }
 * written by the email judge (no task) or by the advice (which reads the whole email). The day pack shows
 * `approval: true` from that mark; item.advise answers with the approval card (itemAdvice.ts).
 *
 * This file holds the facts the decision rests on, gathered for the model; it judges nothing itself.
 */
import prisma from '../../db/prisma';
import createLogger from '../../utils/logger';
import { isAutoReplySubject } from '../triage/autoReply';

const log = createLogger('approvals');
export const APPROVAL_KEY = 'approval';
/** The requester's similar requests are looked for this far back. */
export const SIMILAR_DAYS = 90;
/** His meetings with the requester are looked for this far ahead. */
export const AHEAD_DAYS = 30;
/** Others away: their automatic replies and approval requests this far back. */
export const AWAY_DAYS = 21;
const LINES_MAX = 15;

/** A word that may mean an approval request. Only decides whether the facts below are gathered; the model decides. */
export const MAY_BE_APPROVAL = /\b(approv\w*|permission|request\w*|leave|work(ing)? from home|wfh|sign[- ]?off|reimburs\w*|expense\w*|purchase|access|authori[sz]\w*)\b/i;

/** The approval mark on every email source of the thread (the newest message speaks for it). Never throws. */
export async function markApproval(clientNumber: string, userId: number, threadId: string, why: string, by: string): Promise<number> {
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM wiki_sources WHERE client_number = $1 AND user_id = $2 AND kind = 'email' AND (thread_key = $3 OR external_id = $3)
        ORDER BY occurred_at DESC NULLS LAST LIMIT 1`,
      clientNumber, userId, threadId,
    );
    if (!rows[0]) return 0;
    const { markSource } = await import('../wiki/wikiStore');
    const r = await markSource({ clientNumber, userId }, rows[0].id, { kind: 'meaning', key: APPROVAL_KEY, value: { approval: true, why: String(why ?? '').slice(0, 200) }, by });
    return r.changed ? 1 : 0;
  } catch (e: any) {
    log.warn('approval mark not written', { userId, threadId, error: String(e?.message ?? e).slice(0, 160) });
    return 0;
  }
}

/** Whether the thread's email carries the approval mark. */
export async function isMarkedApproval(clientNumber: string, userId: number, threadId: string): Promise<boolean> {
  const rows = await prisma.$queryRawUnsafe<Array<{ n: number }>>(
    `SELECT count(*)::int AS n FROM wiki_source_marks m JOIN wiki_sources s ON s.id = m.source_id
      WHERE m.client_number = $1 AND m.user_id = $2 AND m.kind = 'meaning' AND m.mark_key = '${APPROVAL_KEY}' AND m.superseded_at IS NULL
        AND s.kind = 'email' AND (s.thread_key = $3 OR s.external_id = $3)`,
    clientNumber, userId, threadId,
  ).catch(() => [{ n: 0 }]);
  return Number(rows[0]?.n ?? 0) > 0;
}

/** The marks a pack email reads: true when its approval mark is current. */
export const approvalOf = (marks: Array<{ kind: string; key?: string; value?: any }>): boolean =>
  marks.some((m) => m.kind === 'meaning' && m.key === APPROVAL_KEY && m.value?.approval === true);

/** The day to answer by: the day before the first requested day, never before today. Null when no day was asked. */
export function respondBy(dates: string[], today: string): string | null {
  const days = dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).sort();
  if (!days.length) return null;
  const before = new Date(`${days[0]}T12:00:00Z`);
  before.setUTCDate(before.getUTCDate() - 1);
  const d = before.toISOString().slice(0, 10);
  return d < today ? today : d;
}

export interface ApprovalFacts {
  /** The requester's earlier emails to him (date: subject), newest first. */
  similar: string[];
  /** His meetings with the requester in the next AHEAD_DAYS (date: title). */
  meetings: string[];
  /** Others away or asking to be: automatic replies and other approval requests lately (date, who: subject or excerpt). */
  away: string[];
  missing: string[];
}

/** The facts an approval decision rests on. Each list is short; what could not be read is said in `missing`. */
export async function approvalFacts(clientNumber: string, userId: number, requester: string, threadId: string, now: Date = new Date()): Promise<ApprovalFacts> {
  const who = requester.toLowerCase();
  const missing: string[] = ['The requester\'s own calendar (Nexeo sees only his)'];
  const [similarRows, awayRows, cal] = await Promise.all([
    prisma.$queryRawUnsafe<Array<{ at: Date; subject: string | null }>>(
      `SELECT DISTINCT ON (COALESCE(raw_payload->>'threadId', id)) created_at AS at, raw_payload->>'subject' AS subject FROM feed_events
        WHERE client_number = $1 AND user_id = $2 AND source_type = 'gmail' AND lower(COALESCE(sender_email, '')) = $3
          AND created_at > $4 AND COALESCE(raw_payload->>'threadId', id) <> $5
        ORDER BY COALESCE(raw_payload->>'threadId', id), created_at DESC`,
      clientNumber, userId, who, new Date(now.getTime() - SIMILAR_DAYS * 86_400_000), threadId,
    ).catch(() => null),
    prisma.$queryRawUnsafe<Array<{ at: Date; sender: string | null; subject: string | null; body: string | null; approval: boolean }>>(
      `SELECT s.occurred_at AS at, s.participants->>0 AS sender, s.title AS subject, left(s.body_text, 300) AS body,
              EXISTS (SELECT 1 FROM wiki_source_marks m WHERE m.source_id = s.id AND m.kind = 'meaning' AND m.mark_key = '${APPROVAL_KEY}' AND m.superseded_at IS NULL) AS approval
         FROM wiki_sources s
        WHERE s.client_number = $1 AND s.user_id = $2 AND s.kind = 'email' AND s.occurred_at > $3
          AND COALESCE(s.thread_key, s.external_id) <> $4 AND lower(COALESCE(s.participants->>0, '')) NOT LIKE $5
          AND (s.title ~* '^\\s*(out|auto|vacation|ooo)'
               OR EXISTS (SELECT 1 FROM wiki_source_marks m WHERE m.source_id = s.id AND m.kind = 'meaning' AND m.mark_key = '${APPROVAL_KEY}' AND m.superseded_at IS NULL))
        ORDER BY s.occurred_at DESC LIMIT 40`,
      clientNumber, userId, new Date(now.getTime() - AWAY_DAYS * 86_400_000), threadId, `%${who}%`,
    ).catch(() => null),
    import('../calendarService').then((c) => c.getEvents(userId, now, new Date(now.getTime() + AHEAD_DAYS * 86_400_000), 250)).catch((e) => ({ events: [], error: String(e?.message ?? e) })),
  ]);
  const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
  const similar = (similarRows ?? []).sort((a, b) => +new Date(b.at) - +new Date(a.at)).slice(0, LINES_MAX).map((r) => `${day(r.at)}: ${String(r.subject ?? '(no subject)').slice(0, 140)}`);
  if (!similarRows) missing.push('The requester\'s earlier emails could not be read');
  const away = (awayRows ?? [])
    .filter((r) => r.approval || isAutoReplySubject(r.subject))
    .slice(0, LINES_MAX)
    .map((r) => `${day(r.at)}, ${String(r.sender ?? '').slice(0, 80)}: ${r.approval ? 'asked for approval' : 'automatic reply'}: ${String(r.subject ?? '').slice(0, 120)} | ${String(r.body ?? '').replace(/\s+/g, ' ').slice(0, 200)}`);
  if (!awayRows) missing.push('Who else is away could not be read');
  const meetings = (cal.events ?? [])
    .filter((e: any) => (e.attendees ?? []).some((a: string) => String(a).toLowerCase() === who))
    .slice(0, LINES_MAX)
    .map((e: any) => `${String(e.start).slice(0, 16).replace('T', ' ')}: ${String(e.title).slice(0, 120)}`);
  if ((cal as any).error) missing.push('His calendar could not be read');
  return { similar, meetings, away, missing };
}
