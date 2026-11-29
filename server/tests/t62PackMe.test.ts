/**
 * Link T62 (founder 29 Nov 2026: Send my log and Send to everyone show only on the lead; the lead is "the user who has
 * admin rights of Nexeo"; both AGREE). Pinned:
 *  - me.admin follows the same rule as requireAdmin (user type SA or AD), never another rule;
 *  - only his own row is read (id AND tenant), so another tenant's user id is never a lead here;
 *  - a read that fails leaves `me` out (the apps then hide the lead-only items), never a guessed true.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const findFirst = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: { user: { findFirst: (...a: any[]) => findFirst(...a) } } }));

import { packMe } from '../src/services/suzi/dayPack';
import { USER_TYPES } from '../src/config/userTypes';

beforeEach(() => findFirst.mockReset());

describe('T62 me.admin', () => {
  it('SA and AD are the lead; ST, BS and an unknown type are not', async () => {
    for (const [t, admin] of [['SA', true], ['AD', true], ['ST', false], ['BS', false], ['ZZ', false]] as const) {
      findFirst.mockResolvedValueOnce({ userType: t });
      expect(await packMe('TMC-0001', 2)).toEqual({ me: { admin } });
    }
  });
  it('matches requireAdmin\'s source of truth for every configured type', async () => {
    for (const [t, cfg] of Object.entries(USER_TYPES)) {
      findFirst.mockResolvedValueOnce({ userType: t });
      expect((await packMe('TMC-0001', 2)).me?.admin).toBe(cfg.isAdmin);
    }
  });
  it('reads only his own row, scoped by tenant; no row = not the lead', async () => {
    findFirst.mockResolvedValueOnce(null);
    expect(await packMe('TMC-0002', 2)).toEqual({ me: { admin: false } });
    expect(findFirst.mock.calls[0][0].where).toEqual({ id: 2, clientNumber: 'TMC-0002' });
  });
  it('a failed read leaves me out, never a guessed true', async () => {
    findFirst.mockRejectedValueOnce(new Error('db down'));
    expect(await packMe('TMC-0001', 2)).toEqual({});
  });
});
