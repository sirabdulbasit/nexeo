/**
 * DEF-547: an invite the mail server refused is not recorded as sent, and the admin is told what to change.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const s = vi.hoisted(() => ({ updates: [] as any[], sendError: null as any }));
vi.mock('../src/db/prisma', () => ({
  default: {
    user: {
      findUnique: async () => ({ id: 7, email: 'new.person@example.com', name: 'New Person', empcode: 'E7' }),
      update: async (a: any) => { s.updates.push(a.data); return {}; },
    },
    tenant: { findUnique: async () => null },
  },
}));
vi.mock('../src/services/configService', () => ({
  getConfig: async (_c: string, k: string) => ({ smtp_host: 'smtp.example.com', smtp_user: 'sender@example.com', smtp_pass: 'x' } as any)[k] ?? null,
}));
vi.mock('nodemailer', () => ({
  default: { createTransport: () => ({ sendMail: async () => { if (s.sendError) throw s.sendError; return {}; } }) },
}));

import { sendInvitation, mailFailureText } from '../src/services/inviteService';

beforeEach(() => { s.updates = []; s.sendError = null; });

describe('DEF-547 invite the mail server refused', () => {
  it('refused sign-in: not recorded as sent, and the message names the mailbox and the fix', async () => {
    s.sendError = Object.assign(new Error('Invalid login: 535 5.7.3 Authentication unsuccessful'), { responseCode: 535, code: 'EAUTH' });
    const r = await sendInvitation(7, 'C-1', 'https://app.example.com');
    expect(r.success).toBe(false);
    expect(s.updates.some(u => 'inviteSentAt' in u)).toBe(false);
    expect(r.error).toContain('sender@example.com');
    expect(r.error).toContain('Email/SMTP');
    expect(r.error).toContain('535 5.7.3');
  });
  it('accepted by the mail server: recorded as sent', async () => {
    const r = await sendInvitation(7, 'C-1', 'https://app.example.com');
    expect(r.success).toBe(true);
    expect(s.updates.filter(u => 'inviteSentAt' in u)).toHaveLength(1);
    expect(s.updates[0]).toHaveProperty('inviteToken');
  });
  it('any other failure keeps the mail server line', () => {
    expect(mailFailureText(new Error('connect ETIMEDOUT'), 'a@example.com')).toBe('Failed to send email: connect ETIMEDOUT');
  });
});
