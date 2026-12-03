/**
 * Link T70 (founder 3 Dec 2026: "how you can improve it and also avoid junk"; NLC AGREE 13:25). The memory gate. Pinned:
 *  1. unsigned requests store nothing;
 *  2. a passing remark, a product request, a rule: nothing stored (the rule comes back as text for Suzi to propose);
 *  3. heard once is kept but is not a fact: state heard_once; explicit = confirmed at once;
 *  4. the same matter again MERGES into the one item and confirms it (no second key);
 *  5. a contradiction changes nothing until memory.resolve; resolve keeps the side he chose;
 *  6. the judge is checked: an invented target becomes a new item; "known" only when the directory holds the person;
 *  7. the personal shelf goes to the personal wiki, never to the profile note; same title in a folder = same entry;
 *  8. heard_once older than 30 days is removed on the next offer;
 *  9. heard_once never reaches a reader: profileOf and the note's text leave it out; a device cannot set a state;
 * 10. a resend of the same offer (same idempotency key) is answered from memory, not judged twice;
 * 11. structure: memoryGate never imports suziPersonal; his words are not logged.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import path from 'path';

import { runMemoryOp, HEARD_ONCE_DAYS, type Judgement, type Deps } from '../src/services/suzi/memoryGate';
import { isHeardOnce, isSettingKey } from '../src/services/suzi/suziW1';

const signed = { signatureVerified: true, deviceId: 'd1' };
const NOW = new Date('2026-12-03T08:00:00Z');

function world(judgement: Judgement | ((offered: string) => Judgement)) {
  const records: Record<string, any> = {};
  const entries: any[] = [];
  let n = 0;
  const judge = vi.fn(async (offered: string) => (typeof judgement === 'function' ? judgement(offered) : judgement));
  const deps: Deps = {
    now: NOW, judge,
    knownPerson: async (name) => name === 'Dana Directory',
    records: async () => records,
    writeRecords: async (notes) => {
      for (const x of notes as any[]) {
        if (x.value === '') delete records[x.key];
        else records[x.key] = { value: x.value, evidence_count: x.evidence_count, updated: x.updated, ...(x.state ? { state: x.state } : {}), ...(x.pending ? { pending: x.pending } : {}) };
      }
      return { ok: true, item: {} };
    },
    personal: async (op, a: any) => {
      if (op === 'personal.list') return { ok: true, item: { entries } };
      if (op === 'personal.remove') { const i = entries.findIndex((e) => e.entry_id === a.entry_id); if (i >= 0) entries.splice(i, 1); return { ok: true, item: { removed: true } }; }
      if (op === 'personal.put') {
        const ex = entries.find((e) => e.entry_id === a.entry_id);
        if (ex) { Object.assign(ex, { text: a.text, facts: a.facts, updated_at: NOW.toISOString() }); return { ok: true, item: { entry_id: ex.entry_id, updated: true } }; }
        const e = { entry_id: `pe_${(n += 1)}`, kind: a.kind, folder: a.folder, title: a.title, text: a.text, facts: a.facts ?? {}, updated_at: NOW.toISOString() };
        entries.push(e); return { ok: true, item: { entry_id: e.entry_id, updated: false } };
      }
      return { ok: false, error: 'unknown_op' };
    },
  };
  const offer = (text: string, extra: Record<string, unknown> = {}) => runMemoryOp('T', 2, 'memory.offer', { text, ...extra }, signed, deps);
  return { records, entries, judge, deps, offer };
}

describe('T70 the memory gate', () => {
  it('unsigned: nothing is judged or stored', async () => {
    const w = world({ outcome: 'keep', shelf: 'official', text: 'x', slug: 'x' });
    const r = await runMemoryOp('T', 2, 'memory.offer', { text: 'He likes short replies.' }, { signatureVerified: false }, w.deps);
    expect(r).toMatchObject({ ok: false, error: 'unsigned' });
    expect(w.judge).not.toHaveBeenCalled();
    expect(w.records).toEqual({});
  });

  it('a passing remark, a product request and a rule store nothing', async () => {
    for (const [outcome, back] of [['drop', 'dropped'], ['request', 'request'], ['rule', 'rule']] as const) {
      const w = world({ outcome, text: 'Always ask the deadline first.' });
      const r: any = await w.offer('whatever was said');
      expect(r.item.outcome).toBe(back);
      expect(w.records).toEqual({}); expect(w.entries).toEqual([]);
      if (outcome === 'rule') expect(r.item.text).toBe('Always ask the deadline first.');
    }
  });

  it('heard once is kept as heard_once; explicit is confirmed at once', async () => {
    const w = world({ outcome: 'keep', shelf: 'official', text: 'He wants "one second" said when she pauses.', slug: 'pause wording' });
    const r: any = await w.offer('say ek second');
    expect(r.item).toMatchObject({ outcome: 'kept', shelf: 'official', id: 'm:pause_wording', state: 'heard_once' });
    expect(w.records['memory.pause_wording'].state).toBe('heard_once');
    const w2 = world({ outcome: 'keep', shelf: 'official', text: 'He wants short replies.', slug: 'short replies' });
    expect(((await w2.offer('remember: short replies', { explicit: true })) as any).item.state).toBe('confirmed');
    expect(w2.records['memory.short_replies']).not.toHaveProperty('state');
  });

  it('the same matter again merges into the one item and confirms it', async () => {
    const w = world((offered) => (offered.includes('again') ? { outcome: 'merge', target: 'm:friend_r', text: 'R is a friend and heads IT at Acme.' } : { outcome: 'keep', shelf: 'official', text: 'R is a friend.', slug: 'friend r' }));
    await w.offer('R is my friend');
    const r: any = await w.offer('again: R heads IT at Acme');
    expect(r.item).toMatchObject({ outcome: 'merged', id: 'm:friend_r', text: 'R is a friend and heads IT at Acme.' });
    expect(Object.keys(w.records)).toEqual(['memory.friend_r']);
    expect(w.records['memory.friend_r']).toMatchObject({ value: 'R is a friend and heads IT at Acme.', evidence_count: 2 });
    expect(w.records['memory.friend_r']).not.toHaveProperty('state');
  });

  it('a contradiction changes nothing until he resolves it; resolve keeps the side he chose', async () => {
    const w = world({ outcome: 'conflict', target: 'm:friend_r', text: 'R heads IT at Bolt.' });
    w.records['memory.friend_r'] = { value: 'R heads IT at Acme.', evidence_count: 1, updated: '2026-12-01T00:00:00Z' };
    const r: any = await w.offer('R is at Bolt');
    expect(r.item).toEqual({ outcome: 'conflict', shelf: 'official', id: 'm:friend_r', existing: 'R heads IT at Acme.', offered: 'R heads IT at Bolt.' });
    expect(w.records['memory.friend_r'].value).toBe('R heads IT at Acme.');
    expect(((await runMemoryOp('T', 2, 'memory.resolve', { id: 'm:friend_r', keep: 'maybe' }, signed, w.deps)) as any).error).toBe('bad_resolve');
    const done: any = await runMemoryOp('T', 2, 'memory.resolve', { id: 'm:friend_r', keep: 'offered' }, signed, w.deps);
    expect(done.item).toMatchObject({ outcome: 'kept', state: 'confirmed', text: 'R heads IT at Bolt.' });
    expect(w.records['memory.friend_r']).toMatchObject({ value: 'R heads IT at Bolt.' });
    expect(w.records['memory.friend_r']).not.toHaveProperty('pending');
    expect(((await runMemoryOp('T', 2, 'memory.resolve', { id: 'm:friend_r', keep: 'existing' }, signed, w.deps)) as any).error).toBe('not_found');
  });

  it('the judge is checked: an invented target is a new item; "known" needs the directory', async () => {
    const w = world({ outcome: 'merge', target: 'm:made_up', shelf: 'official', text: 'He prefers mornings.', slug: 'mornings' });
    expect(((await w.offer('mornings')) as any).item).toMatchObject({ outcome: 'kept', id: 'm:mornings' });
    const k = world({ outcome: 'known', person: 'Dana Directory', text: 'Dana runs IT.' });
    expect(((await k.offer('Dana runs IT')) as any).item).toEqual({ outcome: 'known', where: 'directory' });
    expect(k.records).toEqual({});
    const u = world({ outcome: 'known', person: 'Nobody Here', shelf: 'official', text: 'Nobody runs IT.', slug: 'nobody' });
    expect(((await u.offer('Nobody runs IT')) as any).item.outcome).toBe('kept');
    const st = world({ is: 'setting', outcome: 'keep', shelf: 'official', text: 'Meeting notes are off.', slug: 'notes off' });
    expect(((await st.offer('meeting notes are off')) as any).item.outcome).toBe('dropped');
    expect(st.records).toEqual({});
    const bad = world({ outcome: 'explode' as any });
    expect(((await bad.offer('x y z')) as any).item.outcome).toBe('dropped');
  });

  it('personal goes to the personal wiki, never the profile note; the same title is the same entry', async () => {
    const w = world({ outcome: 'keep', shelf: 'personal', folder: 'family', kind: 'person', title: 'Sam', text: 'Sam is his brother.' });
    const r: any = await w.offer('this is my brother Sam', { explicit: true });
    expect(r.item).toMatchObject({ outcome: 'kept', shelf: 'personal', id: 'pe_1', state: 'confirmed' });
    expect(w.records).toEqual({});
    expect(w.entries[0]).toMatchObject({ folder: 'family', kind: 'person', title: 'Sam', facts: {} });
    const again: any = await w.offer('Sam, my brother');
    expect(again.item).toMatchObject({ outcome: 'merged', id: 'pe_1' });
    expect(w.entries).toHaveLength(1);
    const odd = world({ outcome: 'keep', shelf: 'personal', folder: 'spaceship', kind: 'robot', title: 'Kim', text: 'Kim is a friend.' });
    await odd.offer('Kim is a friend');
    expect(odd.entries[0]).toMatchObject({ folder: 'people', kind: 'note', facts: { state: 'heard_once' } });
  });

  it(`heard_once older than ${HEARD_ONCE_DAYS} days is removed on the next offer; a confirmed item stays`, async () => {
    const w = world({ outcome: 'drop' });
    const old = new Date(NOW.getTime() - 31 * 86_400_000).toISOString();
    w.records['memory.old_guess'] = { value: 'a guess', evidence_count: 1, updated: old, state: 'heard_once' };
    w.records['memory.old_fact'] = { value: 'a fact', evidence_count: 1, updated: old };
    w.records['memory.new_guess'] = { value: 'new', evidence_count: 1, updated: NOW.toISOString(), state: 'heard_once' };
    w.entries.push({ entry_id: 'pe_9', kind: 'note', folder: 'people', title: 'Old', text: 'old', facts: { state: 'heard_once' }, updated_at: old });
    await w.offer('anything');
    expect(Object.keys(w.records).sort()).toEqual(['memory.new_guess', 'memory.old_fact']);
    expect(w.entries).toEqual([]);
  });

  it('a judge that fails stores nothing and says so', async () => {
    const w = world({ outcome: 'keep' });
    w.judge.mockRejectedValueOnce(new Error('down'));
    expect(await w.offer('He likes tea.')).toMatchObject({ ok: false, error: 'judge_unavailable' });
    expect(w.records).toEqual({});
    expect(((await w.offer('')) as any).error).toBe('bad_offer');
  });
});

describe('T70 heard once never reaches a reader', () => {
  it('isHeardOnce marks only the gate\'s state', () => {
    expect(isHeardOnce({ value: 'x', state: 'heard_once' })).toBe(true);
    expect(isHeardOnce({ value: 'x' })).toBe(false);
    expect(isHeardOnce(null)).toBe(false);
  });
  it('settings are told apart from what was learned (founder 3 Dec): own section in the note text', () => {
    expect(['assistant.wake_phrase', 'email.signature', 'settings.voice'].every(isSettingKey)).toBe(true);
    expect(['memory.x', 'brief.emails', 'learned.brief_order', 'speech.counts'].some(isSettingKey)).toBe(false);
    const w1 = fs.readFileSync(path.join(__dirname, '../src/services/suzi/suziW1.ts'), 'utf8');
    expect(w1).toMatch(/'## Settings \(set by him\)'/);
    expect(w1).toMatch(/'## Learned'/);
  });
  const src = (f: string) => fs.readFileSync(path.join(__dirname, '../src/services/suzi', f), 'utf8');
  it('structure: profileOf and the note text skip heard_once; only the gate may set a state; packs and search skip it', () => {
    const w1 = src('suziW1.ts');
    expect(w1).toMatch(/typeof v === 'object' && !isHeardOnce\(v\)\) out\[k\.slice\(8\)\]/);
    expect(w1).toMatch(/!isRawKey\(k\.slice\(8\)\) && !isHeardOnce\(merged\[k\]\)/);
    expect(w1).toMatch(/gate\.from === 'gate' && n\?\.state === 'heard_once'/);
    const p = src('suziPersonal.ts');
    expect(p).toMatch(/if \(e\.facts\.state === 'heard_once'\) continue;/);
    expect(p).toMatch(/COALESCE\(facts->>'state', ''\) <> 'heard_once'/);
  });
  it('structure: the gate never imports the personal wiki and never logs his words', () => {
    const g = src('memoryGate.ts');
    expect(g).not.toMatch(/from ['"].*suziPersonal['"]|import\(['"].*suziPersonal['"]\)/);
    for (const line of g.split('\n').filter((l) => l.includes('log.'))) expect(line.slice(line.indexOf('{'))).not.toMatch(/\b(text|offered|existing|pending|title)\b/);
    const act = src('suziAct.ts');
    expect(act).toMatch(/memoryReplies\.get\(seenKey\)/);
  });
});
