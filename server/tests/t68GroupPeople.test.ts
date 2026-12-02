/**
 * Link T68 (founder 2 Dec 2026): "send an email to infra". Pinned:
 *  1. the model chooses departments only from the directory's own list; a name it invents is dropped;
 *  2. no clearly matching department = [] (Suzi asks him who), never a guess;
 *  3. each chosen department's head first (wherever the head's record sits), then members in the model's department order, by name, at most MAX_GROUP;
 *  4. with q, only people of those departments whose name matches; the user himself is never offered;
 *  5. person_id only for someone already in his contacts; the address always;
 *  6. stale and no-address directory rows never come back (the SQL filters them).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: { $queryRawUnsafe: (...a: any[]) => query(...a) } }));

import { MAX_GROUP, departmentsOf, forgetChoices, groupPeople, nameMatches, searchGroup, type Member } from '../src/services/suzi/suziGroupPeople';

const m = (name: string, department: string, extra: Partial<Member> = {}): Member => ({ sourceId: `s_${name}`, name, email: `${name.toLowerCase().replace(/ /g, '.')}@example.com`, department, ...extra });
const members: Member[] = [
  m('Zed Admin', 'IT', { departmentHead: 'Head Person', designation: 'Engineer' }),
  m('Amy Net', 'IT', { departmentHead: 'Head Person' }),
  m('Head Person', 'Management'),
  m('Cal Cloud', 'Cloud & IT'),
  m('Fin One', 'Finance'),
  m('The User', 'IT'),
];

beforeEach(() => { query.mockReset(); forgetChoices(); });

describe('groupPeople', () => {
  it('head first (from another department), then members, closest department first, by name; others left out; the user never offered', () => {
    const r = groupPeople(members, ['IT', 'Cloud & IT'], { ownEmail: 'the.user@example.com' });
    expect(r.map((p) => p.name)).toEqual(['Head Person', 'Amy Net', 'Zed Admin', 'Cal Cloud']);
    expect(r[0]).toMatchObject({ reason: 'heads IT', department: 'Management' });
    expect(r[1]).toMatchObject({ reason: 'in IT', email: 'amy.net@example.com' });
    expect(r.find((p) => p.name === 'Fin One')).toBeUndefined();
  });

  it('with q, only matching names within the group', () => {
    expect(groupPeople(members, ['IT'], { q: 'amy' }).map((p) => p.name)).toEqual(['Amy Net']);
    expect(groupPeople(members, ['IT'], { q: 'fin' })).toEqual([]);
    expect(nameMatches('Ali Haider', 'ali h')).toBe(true);
    expect(nameMatches('Ali Haider', 'bob')).toBe(false);
  });

  it('person_id only for a contact; at most MAX_GROUP', () => {
    const r = groupPeople(members, ['IT'], { contactIds: new Map([['amy.net@example.com', 'p1']]) });
    expect(r.find((p) => p.name === 'Amy Net')!.person_id).toBe('p1');
    expect(r.find((p) => p.name === 'Zed Admin')).not.toHaveProperty('person_id');
    const many = Array.from({ length: 30 }, (_, i) => m(`Person ${String(i).padStart(2, '0')}`, 'Cloud'));
    expect(groupPeople(many, ['Cloud'])).toHaveLength(MAX_GROUP);
  });

  it('departments listed once, sorted', () => {
    expect(departmentsOf(members)).toEqual(['Cloud & IT', 'Finance', 'IT', 'Management']);
  });
});

describe('searchGroup', () => {
  const rows = members.map((x) => ({ id: x.sourceId, title: x.name, f: { email: x.email, departmentName: x.department, departmentHead: x.departmentHead, designation: x.designation } }));
  const answer = (sql: string) => {
    if (sql.includes('FROM wiki_sources')) return Promise.resolve(rows);
    if (sql.includes('FROM users')) return Promise.resolve([{ email: 'the.user@example.com' }]);
    return Promise.resolve([]);
  };

  it('the model sees the directory departments; an invented department is dropped', async () => {
    query.mockImplementation(answer);
    const pick = vi.fn(async (_g: string, deps: string[]) => { expect(deps).toEqual(['Cloud & IT', 'Finance', 'IT', 'Management']); return ['Made Up Dept', 'Cloud & IT']; });
    const r = await searchGroup('T', 2, 'infra', undefined, { pick });
    expect(pick).toHaveBeenCalledWith('infra', expect.any(Array), { clientNumber: 'T', userId: 2 });
    expect(r.map((p) => p.name)).toEqual(['Cal Cloud']);
    const sql = String(query.mock.calls.find((c) => String(c[0]).includes('FROM wiki_sources'))![0]);
    expect(sql).toMatch(/details->>'stale', 'false'\) <> 'true'/);
    expect(query.mock.calls.find((c) => String(c[0]).includes('FROM wiki_sources'))!.slice(1)).toEqual(['T', 'TMC Employee Directory']);
  });

  it('no clearly matching department gives []', async () => {
    query.mockImplementation(answer);
    expect(await searchGroup('T', 2, 'astronauts', undefined, { pick: async () => [] })).toEqual([]);
  });

  it('the choice is kept per company and words (one model call)', async () => {
    query.mockImplementation(answer);
    const pick = vi.fn(async () => ['IT']);
    await searchGroup('T', 2, 'infra', undefined, { pick, now: 1000 });
    await searchGroup('T', 2, 'Infra', 'amy', { pick, now: 2000 });
    expect(pick).toHaveBeenCalledTimes(1);
  });
});
