/**
 * Link T67 (both AGREE 1 Dec 2026; DEF-534): the pack's `profile.work`, his own work identity from his People note.
 * Pinned:
 *  1. the agreed fields only, named as agreed; never his personnel number, phone, grade or direct reports;
 *  2. `joined` is YYYY-MM-DD or left out; every field optional; a record with no work field gives no `work`;
 *  3. one record speaks (the one with most work fields); fields are never mixed across records;
 *  4. the note read is his own: by his sign-in address, live (not superseded/deleted), new Wiki only, his user only;
 *  5. no sign-in address or no note = null (the pack then leaves `work` out).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const query = vi.fn();
const findUser = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: { $queryRawUnsafe: (...a: any[]) => query(...a), user: { findFirst: (...a: any[]) => findUser(...a) } } }));

import { packWork, workOf } from '../src/services/suzi/profileWork';

const directory = {
  title: 'Test Person', designation: 'Lead', departmentName: 'Test Office', businessUnit: 'Test Unit',
  reportsTo: 'Manager Name', departmentHead: 'Head Name', hrbp: 'Partner Name', location: 'Floor 1, Test Building',
  joiningDate: '2025-01-15', integration: 'Test Directory',
  personalNo: 'X-0001', phone: '920000000001', employeeGL: 'GL 01',
  directReports: '[{"name":"Someone Else","personalNo":"X-0002"}]', directReportsCount: '1',
};

beforeEach(() => { query.mockReset(); findUser.mockReset(); });

describe('workOf', () => {
  it('carries the agreed fields, named as agreed, and nothing about anyone else', () => {
    const w = workOf([directory], '2026-12-01T13:20:10.010Z');
    expect(w).toEqual({
      name: 'Test Person', designation: 'Lead', department: 'Test Office', business_unit: 'Test Unit',
      reports_to: 'Manager Name', department_head: 'Head Name', hrbp: 'Partner Name', location: 'Floor 1, Test Building',
      joined: '2025-01-15', source: 'Test Directory', updated_at: '2026-12-01T13:20:10.010Z',
    });
    const s = JSON.stringify(w);
    for (const leak of ['X-0001', '920000000001', 'GL 01', 'Someone Else', 'X-0002']) expect(s).not.toContain(leak);
  });

  it('joined is a date or left out; empty fields are left out', () => {
    expect(workOf([{ ...directory, joiningDate: 'last year', hrbp: '  ' }], null)).not.toHaveProperty('joined');
    expect(workOf([{ ...directory, hrbp: '  ' }], null)).not.toHaveProperty('hrbp');
    expect(workOf([{ ...directory, joiningDate: '2025-01-15T00:00:00Z' }], null)!.joined).toBe('2025-01-15');
  });

  it('a record with no work field (only a name) gives no work', () => {
    expect(workOf([{ title: 'Test Person', integration: 'X' }], null)).toBeNull();
    expect(workOf([], null)).toBeNull();
    expect(workOf(null, null)).toBeNull();
  });

  it('the record with most work fields speaks alone; fields are never mixed', () => {
    const thin = { title: 'T P', designation: 'Other title', integration: 'Thin Source' };
    const w = workOf([thin, directory], null)!;
    expect(w.designation).toBe('Lead');
    expect(w.source).toBe('Test Directory');
    expect(workOf([thin], null)).toEqual({ name: 'T P', designation: 'Other title', source: 'Thin Source' });
  });
});

describe('packWork', () => {
  it('reads his own live new-Wiki note by his sign-in address', async () => {
    findUser.mockResolvedValue({ email: ' Test.Person@Example.com ' });
    query.mockResolvedValue([{ records: [directory], at: new Date('2026-12-01T13:20:10.010Z') }]);
    const w = await packWork('T', 2);
    expect(w).toMatchObject({ designation: 'Lead', reports_to: 'Manager Name' });
    const [sql, ...params] = query.mock.calls[0];
    expect(params).toEqual(['T', 2, 'test.person@example.com']);
    expect(sql).toMatch(/user_id = \$2/);
    expect(sql).toMatch(/metadata->>'wiki' = '2'/);
    expect(sql).toMatch(/status NOT IN \('superseded', 'deleted'/);
    expect(sql).toMatch(/'emails' @> jsonb_build_array\(\$3::text\)/);
    expect(findUser.mock.calls[0][0].where).toEqual({ id: 2, clientNumber: 'T' });
  });

  it('no sign-in address or no note gives null', async () => {
    findUser.mockResolvedValue({ email: null });
    expect(await packWork('T', 2)).toBeNull();
    expect(query).not.toHaveBeenCalled();
    findUser.mockResolvedValue({ email: 'a@b.com' });
    query.mockResolvedValue([]);
    expect(await packWork('T', 2)).toBeNull();
  });
});
