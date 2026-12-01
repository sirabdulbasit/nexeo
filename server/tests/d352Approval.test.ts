/**
 * D-352 (T66; founder 1 Dec 2026, both AGREE 13:10): "since approval required on email, it should be shown along the
 * email with Approve/Decline/Ask detail; whenever action taken it is replied through email."
 * Pinned:
 *  1. RESPOND BY: the day before the first requested day, never before today; no day asked → null.
 *  2. CARD: an approval answer gives kind "approval", the request, the analysis and three email.draft actions with the
 *     agreed intents; the recommended one is the single `suggest`. A similar request the model made up is dropped.
 *  3. ONLY WHEN GATHERED: without the approval facts (any other email), an "approval" in the answer is ignored and the
 *     advice is exactly as before; the approval section is not in the prompt.
 *  4. PACK: the approval mark on the Wiki source gives `approval: true` on the pack email, and nothing otherwise.
 *  5. REPLY: email.draft knows exactly the three intents of the contract; any other intent is refused before writing.
 */
import { describe, it, expect, vi } from 'vitest';
const db = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock('../src/db/prisma', () => ({ default: { $queryRawUnsafe: async () => db.rows } }));
import { respondBy, approvalOf, APPROVAL_KEY } from '../src/services/suzi/approvals';
import { parseItemAdvice, advisePrompt, approvalCard, senderOf, APPROVAL_INTENTS, type Gathered } from '../src/services/suzi/itemAdvice';
import { REPLY_INTENTS, runEmailOp } from '../src/services/suzi/suziEmail';
import { toPackEmail } from '../src/services/suzi/dayPack';

const FACTS = { similar: ['2026-11-10: Leave request for 12 Nov', '2026-11-20: Weekly report'], meetings: ['2026-12-03 11:00: Sprint review'], away: [], missing: ['The requester\'s own calendar (Nexeo sees only his)'] };
const G = (o: Partial<Gathered> = {}): Gathered => ({
  kind: 'email', id: 'th1', state: '1|2026-12-01|approval', threadId: 'th1',
  item: 'EMAIL THREAD "Request for Work From Home for Two Days" ...',
  people: [{ ref: 'person:1', id: 'p-ali', name: 'Ali Haidar', email: 'ali@x.com' }],
  notes: [], tasks: [], decisions: [], rules: [], goals: [], missing: [],
  approval: { marked: true, requester: { person_id: 'p-ali', name: 'Ali Haidar', email: 'ali@x.com' }, facts: FACTS },
  ...o,
});
const answer = (approval: any) => JSON.stringify({ what: 'Approve: no deadline depends on him those days', how: ['Approve the two days'], suggest: null, rests_on: ['item'], missing: [], approval });
const APPROVAL = { is: true, ask: 'Work from home on 3 and 4 Dec', dates: ['2026-12-04', '2026-12-03'], amount: null, commitments: [{ date: '2026-12-03', line: 'Sprint review 11:00' }], similar: ['2026-11-10: Leave request for 12 Nov', '2026-11-25: Leave request for 26 Nov'], conflicts: [], recommend: 'approve' };

describe('D-352 approval requests stay on the email', () => {
  it('RESPOND BY: the day before the first requested day, never before today', () => {
    expect(respondBy(['2026-12-04', '2026-12-03'], '2026-12-01')).toBe('2026-12-02');
    expect(respondBy(['2026-12-01'], '2026-12-01')).toBe('2026-12-01');
    expect(respondBy([], '2026-12-01')).toBeNull();
  });

  it('CARD: request, analysis and the three replies; the recommended one is the button; made-up history dropped', () => {
    const a = parseItemAdvice(answer(APPROVAL), G(), advisePrompt(G()).refs)!;
    expect(a.kind).toBe('approval');
    expect(a.approval!.ask).toBe('Work from home on 3 and 4 Dec');
    expect(a.approval!.dates).toEqual(['2026-12-03', '2026-12-04']);
    expect(a.approval!.requester).toEqual({ person_id: 'p-ali', name: 'Ali Haidar', email: 'ali@x.com' });
    expect(a.approval!.analysis.commitments).toEqual([{ date: '2026-12-03', line: 'Sprint review 11:00' }]);
    expect(a.approval!.analysis.similar).toEqual({ count: 1, days: 90, lines: ['2026-11-10: Leave request for 12 Nov'] });
    expect(a.actions!.map((x) => [x.op, x.args.thread_id, x.args.intent, x.label])).toEqual([
      ['email.draft', 'th1', 'approve', 'Approve'], ['email.draft', 'th1', 'decline', 'Decline'], ['email.draft', 'th1', 'ask_detail', 'Ask for detail'],
    ]);
    expect(a.suggest).toEqual({ op: 'email.draft', args: { thread_id: 'th1', intent: 'approve' }, label: 'Approve' });
    const ask = approvalCard({ approval: { ...APPROVAL, recommend: 'maybe' } }, G())!;
    expect(ask.suggest.args.intent).toBe('ask_detail');
  });

  it('ONLY WHEN GATHERED: any other email keeps the advice as before', () => {
    const g = G({ approval: undefined });
    expect(advisePrompt(g).text).not.toContain('APPROVAL?');
    expect(advisePrompt(G()).text).toContain('APPROVAL?');
    const a = parseItemAdvice(answer(APPROVAL), g, advisePrompt(g).refs)!;
    expect(a.kind).toBeUndefined();
    expect(a.actions).toBeUndefined();
    expect(a.approval).toBeUndefined();
    expect(parseItemAdvice(answer(null), G(), advisePrompt(G()).refs)!.kind).toBeUndefined();
  });

  it('REQUESTER: a message that names the sender without an address takes the email\'s own From line (live, 1 Dec)', () => {
    const mine = new Set(['basit@x.com']);
    expect(senderOf('Ali Haidar', 'Ali Haidar <ali@x.com>', mine)).toBe('Ali Haidar <ali@x.com>');
    expect(senderOf('Ali Haidar <ali@x.com>', 'Someone <s@x.com>', mine)).toBe('Ali Haidar <ali@x.com>');
    expect(senderOf('Ali Haidar', 'Basit <basit@x.com>', mine)).toBe('Ali Haidar');
  });

  it('PACK: the approval mark gives approval: true, and nothing otherwise', () => {
    expect(approvalOf([{ kind: 'meaning', key: APPROVAL_KEY, value: { approval: true } }])).toBe(true);
    expect(approvalOf([{ kind: 'meaning', key: 'company:x.com', value: { approval: true } }, { kind: 'attention', value: { class: 'needs_you' } }])).toBe(false);
    const base = { feedEventId: 'fe1', threadId: 'th1', from: 'Ali <ali@x.com>', subject: 'WFH', receivedAt: '2026-12-01T03:00:00Z' };
    expect((toPackEmail({ ...base, approval: true }, 'Asia/Karachi') as any).approval).toBe(true);
    expect('approval' in toPackEmail(base, 'Asia/Karachi')).toBe(false);
  });

  it('REPLY: exactly the three intents of the contract; another intent is refused before anything is written', async () => {
    expect(Object.keys(REPLY_INTENTS).sort()).toEqual([...APPROVAL_INTENTS].sort());
    db.rows = [{ id: 'fe1', source_id: 'm1', subject: 'WFH', sender_email: 'ali@x.com', thread_id: 'th1' }];
    const r = await runEmailOp('TMC-0001', 2, 'email.draft', { thread_id: 'th1', intent: 'approve_all' }, false);
    expect(r).toMatchObject({ ok: false, error: 'bad_intent' });
  });
});
