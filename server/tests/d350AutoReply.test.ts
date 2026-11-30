/**
 * D-350 (founder 30 Nov 2026, relayed by Suzi-Mac-Builder 19:33): "before sharing, you (or Nexeo) should analyze it."
 * Salman's out-of-office, answering the Tridorian invoice delegated to him (due that day), was shown as a card; the
 * real fact (the person he gave a due-today item to is away) reached nothing. And the invoice had gone to him twice.
 * Pinned:
 *  A1. ONE definition of an automatic reply (autoReply.ts), anchored at the start of the subject; the triage system
 *      rule uses that very source string (no second copy: `protection-with-two-implementations`);
 *  A2. an automatic reply never reaches his board from the Wiki emails, whatever its attention mark says;
 *  A3. an automatic reply on a thread of its own, FROM the person the task went to, after it went, on the same
 *      subject, is that task's history ("automatic reply"); another sender, another subject, an earlier one, or a
 *      person's real reply off-thread is not;
 *  A4. the advice on such a task is told the person is away and shown whom else it could go to;
 *  A5. the same email is not delegated to the same person twice within 30 minutes by a click (already_delegated);
 *      a rule's forward is not stopped by this.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

const query = vi.fn();
const userFind = vi.fn();
vi.mock('../src/db/prisma', () => ({
  default: {
    $queryRawUnsafe: (...a: any[]) => query(...a),
    $executeRawUnsafe: vi.fn(async () => 1),
    user: { findFirst: (...a: any[]) => userFind(...a) },
    agentAction: { findFirst: vi.fn(async () => null), update: vi.fn() },
  },
}));
const forwardEmail = vi.fn();
const latestMail = vi.fn();
vi.mock('../src/services/suzi/suziEmail', async (orig) => ({ ...(await orig() as any), forwardEmail: (...a: any[]) => forwardEmail(...a), latestMail: (...a: any[]) => latestMail(...a), saveToGmailDrafts: vi.fn(async () => ({ ok: true, item: { sent: true } })) }));
const personById = vi.fn();
vi.mock('../src/services/suzi/suziPeople', async (orig) => ({ ...(await orig() as any), personById: (...a: any[]) => personById(...a) }));

import { isAutoReplySubject, bareSubject, AUTO_REPLY_SUBJECT_SOURCE } from '../src/services/triage/autoReply';
import { placeOf } from '../src/services/suzi/wikiEmails';
import { taskReplies } from '../src/services/suzi/suziTaskTrail';
import { advisePrompt, ITEM_SYSTEM, type Gathered } from '../src/services/suzi/itemAdvice';
import { emailDelegate, DELEGATE_AGAIN_MS } from '../src/services/suzi/suziDelegate';

beforeEach(() => {
  for (const f of [query, userFind, forwardEmail, latestMail, personById]) f.mockReset();
  userFind.mockResolvedValue({ email: 'basit@tmc.com' });
});

describe('A1: one definition of an automatic reply', () => {
  it('machine answers are caught, at the start of the subject only', () => {
    for (const s of ['Out of office Re: Fwd: Invoice from Tridorian Pte. Ltd. Due Today : INV-4770', 'Automatic reply: Q4 plan', 'Auto: hello', 'AutoReply: x', 'OOO: back Monday', 'Out of the office until 5 Dec']) expect(isAutoReplySubject(s)).toBe(true);
    for (const s of ['Ali on leave next week: cover plan', 'Re: out of office party', 'Invoice INV-4770', '', null]) expect(isAutoReplySubject(s as any)).toBe(false);
  });
  it('the subject it answers is matched without prefixes or spacing', () => {
    expect(bareSubject('Out of office Re: Fwd: Invoice from Tridorian Pte. Ltd. Due Today : INV-4770')).toBe(bareSubject('Invoice from Tridorian Pte. Ltd. Due Today :  INV-4770'));
    expect(bareSubject('Automatic reply: RE: FW: Budget')).toBe('budget');
  });
  it('the triage system rule uses the same source string, not a copy', () => {
    const src = readFileSync(path.join(__dirname, '../src/services/triage/systemRuleSeeder.ts'), 'utf8');
    expect(src).toContain("{ field: 'subject', op: 'matches', value: AUTO_REPLY_SUBJECT_SOURCE }");
    expect(src).not.toMatch(/out of office\|out-of-office/);
    expect(new RegExp(AUTO_REPLY_SUBJECT_SOURCE, 'i').test('Out of office Re: x')).toBe(true);
  });
});

describe('A2: never on his board', () => {
  it('an automatic reply takes no place, judged or not; a person\'s email keeps its place', () => {
    const subj = 'Out of office Re: Fwd: Invoice';
    expect(placeOf([], subj)).toBe('none');
    expect(placeOf([{ kind: 'attention', value: { class: 'needs_you' } }], subj)).toBe('none');
    expect(placeOf([{ kind: 'attention', value: { class: 'for_your_knowledge' } }], subj)).toBe('none');
    expect(placeOf([], 'Invoice INV-4770')).toBe('email');
    expect(placeOf([{ kind: 'attention', value: { class: 'for_your_knowledge' } }], 'Ali on leave next week')).toBe('fyi');
  });
});

describe('A3: the automatic reply reaches the task it answers', () => {
  const SINCE = '2026-11-30T14:19:31.839Z';
  const task = { id: 't1', title: 'Invoice from Tridorian Pte. Ltd. Due Today :  INV-4770', metadata: { watch: { email: 'salman@tmc.com', person: 'Salman Sohail' }, suziThreads: [{ thread_id: 'fwd1', since: SINCE }] } };
  const ooo = (o: any = {}) => ({ thread_key: 'ooo1', external_id: 'ooo1', occurred_at: new Date('2026-11-30T14:20:55Z'), sender: 'Salman Sohail <salman@tmc.com>', title: 'Out of office Re: Fwd: Invoice from Tridorian Pte. Ltd. Due Today : INV-4770', body: 'I am out of the office, with limited connectivity. I will reply on my return.', ...o });
  const wire = (autoRows: any[]) => query.mockImplementation(async (sql: string) => (sql.includes("title ~*") ? autoRows : []));

  it('off-thread, from the person, after it went, same subject: in the task\'s history', async () => {
    wire([ooo()]);
    const r = (await taskReplies('T', 2, [task])).get('t1')!;
    expect(r).toEqual([expect.objectContaining({ change: 'automatic reply', who: 'Salman Sohail', thread_id: 'ooo1', from: 'salman@tmc.com', note: expect.stringContaining('out of the office') })]);
    const sql = String(query.mock.calls.find((c) => String(c[0]).includes('title ~*'))![0]);
    expect(sql).toContain('client_number = $1 AND user_id = $2');
  });
  it('another sender, another subject, an earlier one, or not an automatic reply: nothing', async () => {
    for (const row of [ooo({ sender: 'Ali <ali@tmc.com>' }), ooo({ title: 'Out of office Re: Payroll' }), ooo({ occurred_at: new Date('2026-11-30T14:00:00Z') }), ooo({ title: 'Re: Fwd: Invoice from Tridorian Pte. Ltd. Due Today : INV-4770' })]) {
      wire([row]);
      expect((await taskReplies('T', 2, [task])).get('t1')).toBeUndefined();
    }
  });
  it('a task never emailed (no linked thread) is not matched', async () => {
    wire([ooo()]);
    expect((await taskReplies('T', 2, [{ ...task, metadata: { watch: task.metadata.watch } }])).size).toBe(0);
  });
});

describe('A4: the advice knows the person is away', () => {
  it('the rule, and whom else a task could go to', () => {
    expect(ITEM_SYSTEM).toContain('"automatic reply" saying they are away');
    expect(ITEM_SYSTEM).toContain('never "Wait" or "Follow up"');
    const g: Gathered = {
      kind: 'task', id: 't1', state: 's', threadId: null, item: 'TASK "Invoice" ... automatic reply', notes: [], tasks: [], decisions: [], rules: [], goals: [], missing: [],
      people: [{ ref: 'person:1', id: 'p-sal', name: 'Salman Sohail', email: 'salman@tmc.com' }, { ref: 'person:2', id: 'p-hamza', name: 'Hamza Mehdi', email: 'hamza@tmc.com', heads: ['Accounts'] }],
    };
    const { text } = advisePrompt(g);
    expect(text).toContain('Department heads in his company, whom the task could go to instead:\n- person:2 | Hamza Mehdi <hamza@tmc.com> | heads Accounts');
    expect(advisePrompt({ ...g, people: [g.people[0]] }).text).not.toContain('Department heads');
  });
  it('others in the away person\'s department come first, with their job titles; nobody unfitting is named', () => {
    expect(ITEM_SYSTEM).toContain('first someone from "Others in" their department whose job title fits');
    expect(ITEM_SYSTEM).toContain('Never name anyone whose department does not fit the work');
    expect(ITEM_SYSTEM).toContain('never say what a department usually does unless the record says so');
    const g: Gathered = {
      kind: 'task', id: 't1', state: 's', threadId: null, item: 'TASK', notes: [], tasks: [], decisions: [], rules: [], goals: [], missing: [],
      people: [{ ref: 'person:1', id: 'p-sal', name: 'Salman Sohail', email: 'salman@tmc.com' }, { ref: 'person:2', id: 'p-moh', name: 'Mohsin Raza', email: 'mohsin@tmc.com', peer: { dept: 'Finance', of: 'Salman Sohail', title: 'Manager Account & Finance' } }],
    };
    const { text } = advisePrompt(g);
    expect(text).toContain('Others in Finance, where Salman Sohail works:\n- person:2 | Mohsin Raza <mohsin@tmc.com> | Manager Account & Finance');
    expect(text.split('People in it:')[1].split('\n\n')[0]).not.toContain('Mohsin');
  });
});

describe('A5: one forward per email and person', () => {
  beforeEach(() => {
    latestMail.mockResolvedValue({ id: 'fe1', sourceId: 's', subject: 'Invoice', senderEmail: 'x@y.com', gmailThreadId: 'th1' });
    personById.mockResolvedValue({ id: 'p-sal', name: 'Salman Sohail', email: 'Salman@tmc.com' });
    forwardEmail.mockResolvedValue({ ok: true, item: { draft_id: '1' } });
  });
  it('a second click within 30 minutes is refused, nothing forwarded', async () => {
    query.mockImplementation(async (sql: string) => (sql.includes("input->'delegate'->>'thread_id' = $3") ? [{ at: new Date(Date.now() - 49_000) }] : []));
    const r = await emailDelegate('T', 2, { email_id: 'th1', person_id: 'p-sal' }, true, {} as any);
    expect(r).toEqual({ ok: false, error: 'already_delegated', detail: 'this email already went to Salman Sohail 1 min ago' });
    expect(forwardEmail).not.toHaveBeenCalled();
    const call = query.mock.calls.find((c) => String(c[0]).includes("input->'delegate'"))!;
    expect(call.slice(1, 5)).toEqual(['T', 2, 'th1', 'salman@tmc.com']);
    expect(Date.now() - (call[5] as Date).getTime()).toBeGreaterThanOrEqual(DELEGATE_AGAIN_MS - 1000);
    expect(String(call[0])).toContain("IN ('held', 'sending', 'sent')");
  });
  it('none before: it goes; a rule\'s forward is never checked this way', async () => {
    query.mockResolvedValue([]);
    await emailDelegate('T', 2, { email_id: 'th1', person_id: 'p-sal' }, true, {} as any);
    expect(forwardEmail).toHaveBeenCalledTimes(1);
    query.mockReset(); query.mockResolvedValue([{ at: new Date() }]);
    await emailDelegate('T', 2, { email_id: 'th1', person_id: 'p-sal' }, true, { byRule: true } as any);
    expect(query.mock.calls.some((c) => String(c[0]).includes("input->'delegate'->>'thread_id' = $3"))).toBe(false);
    expect(forwardEmail).toHaveBeenCalledTimes(2);
  });
});
