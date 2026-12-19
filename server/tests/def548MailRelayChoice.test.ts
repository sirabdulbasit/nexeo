/**
 * DEF-548: a client chooses one way to send email, IP Relay (address and port, no password) or SMTP (sign-in).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const s = vi.hoisted(() => ({ cfg: {} as Record<string, string>, made: [] as any[], sendError: null as any, updates: [] as any[] }));
vi.mock('../src/services/configService', () => ({ getConfig: async (_c: string, k: string) => s.cfg[k] ?? null }));
vi.mock('nodemailer', () => ({
  default: { createTransport: (o: any) => { s.made.push(o); return { sendMail: async () => { if (s.sendError) throw s.sendError; return {}; }, verify: async () => true }; } },
}));
vi.mock('../src/db/prisma', () => ({
  default: {
    user: { findUnique: async () => ({ id: 7, email: 'new.person@example.com', name: 'New Person', empcode: 'E7' }), update: async (a: any) => { s.updates.push(a.data); return {}; } },
    tenant: { findUnique: async () => null },
  },
}));

import { mailMode, mailTransportOptions, mailConfigured, readMailSettings, buildClientTransporter } from '../src/services/mailTransport';
import { sendInvitation } from '../src/services/inviteService';

const SMTP = { smtp_host: 'smtp.example.com', smtp_port: '587', smtp_user: 'sender@example.com', smtp_pass: 'secret', smtp_from: 'sender@example.com' };
beforeEach(() => { s.cfg = {}; s.made = []; s.sendError = null; s.updates = []; delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS; });

describe('DEF-548 the choice', () => {
  it('nothing saved, or anything unknown, means SMTP: clients set up before the choice are unchanged', () => {
    expect(mailMode(null)).toBe('smtp'); expect(mailMode('')).toBe('smtp'); expect(mailMode('other')).toBe('smtp');
    expect(mailMode('relay')).toBe('relay'); expect(mailMode(' Relay ')).toBe('relay');
  });
  it('SMTP: signs in with the saved mailbox, exactly as before', async () => {
    s.cfg = { ...SMTP };
    await buildClientTransporter('C-1');
    expect(s.made[0]).toEqual({ host: 'smtp.example.com', port: 587, secure: false, auth: { user: 'sender@example.com', pass: 'secret' } });
  });
  it('IP Relay: address and port only, and NO sign-in even when a mailbox password is still saved', async () => {
    s.cfg = { ...SMTP, smtp_mode: 'relay', smtp_relay_host: '10.1.2.3', smtp_relay_port: '2525' };
    await buildClientTransporter('C-1');
    expect(s.made[0].host).toBe('10.1.2.3'); expect(s.made[0].port).toBe(2525); expect(s.made[0].secure).toBe(false);
    expect(s.made[0]).not.toHaveProperty('auth');
    expect(JSON.stringify(s.made[0])).not.toContain('secret');
  });
  it('IP Relay: port 25 when none is saved or it is not a port', async () => {
    s.cfg = { smtp_mode: 'relay', smtp_relay_host: 'relay.example.com' };
    expect((await readMailSettings('C-1')).relayPort).toBe(25);
    s.cfg.smtp_relay_port = 'abc'; expect((await readMailSettings('C-1')).relayPort).toBe(25);
    s.cfg.smtp_relay_port = '70000'; expect((await readMailSettings('C-1')).relayPort).toBe(25);
  });
  it('a relay given by name keeps the certificate check; a bare IP address cannot match a name, so it is not checked', async () => {
    s.cfg = { smtp_mode: 'relay', smtp_relay_host: 'relay.example.com' };
    expect(mailTransportOptions(await readMailSettings('C-1'))).not.toHaveProperty('tls');
    s.cfg.smtp_relay_host = '10.1.2.3';
    expect(mailTransportOptions(await readMailSettings('C-1')).tls).toEqual({ rejectUnauthorized: false });
  });
  it('IP Relay chosen with no address: a plain error, and never a silent fall back to the mailbox', async () => {
    s.cfg = { ...SMTP, smtp_mode: 'relay' };
    const st = await readMailSettings('C-1');
    expect(mailConfigured(st)).toBe(false);
    expect(() => mailTransportOptions(st)).toThrow(/no relay address/);
    await expect(buildClientTransporter('C-1')).rejects.toThrow(/no relay address/);
    expect(s.made).toHaveLength(0);
  });
  it('configured: relay needs only the address, SMTP needs host and user', async () => {
    s.cfg = { smtp_mode: 'relay', smtp_relay_host: '10.1.2.3' }; expect(mailConfigured(await readMailSettings('C-1'))).toBe(true);
    s.cfg = { smtp_host: 'smtp.example.com' }; expect(mailConfigured(await readMailSettings('C-1'))).toBe(false);
  });
});

describe('DEF-548 an invite through the relay', () => {
  it('is sent with no sign-in and recorded as sent', async () => {
    s.cfg = { smtp_mode: 'relay', smtp_relay_host: '10.1.2.3', smtp_from: 'notify@example.com' };
    const r = await sendInvitation(7, 'C-1', 'https://app.example.com');
    expect(r.success).toBe(true); expect(s.made[0]).not.toHaveProperty('auth');
    expect(s.updates.filter(u => 'inviteSentAt' in u)).toHaveLength(1);
  });
  it('refused by the relay: the admin is told the relay has to allow the Nexeo server', async () => {
    s.cfg = { smtp_mode: 'relay', smtp_relay_host: '10.1.2.3', smtp_from: 'notify@example.com' };
    s.sendError = Object.assign(new Error('550 5.7.54 Unable to relay'), { responseCode: 550 });
    const r = await sendInvitation(7, 'C-1', 'https://app.example.com');
    expect(r.success).toBe(false);
    expect(r.error).toContain('relay'); expect(r.error).toContain('allow the address of the Nexeo server'); expect(r.error).toContain('550 5.7.54');
    expect(s.updates.some(u => 'inviteSentAt' in u)).toBe(false);
  });
});
