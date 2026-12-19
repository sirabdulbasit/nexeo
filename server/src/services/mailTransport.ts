import net from 'net';
import nodemailer from 'nodemailer';
import { getConfig } from './configService';

/**
 * DEF-548 (19 Dec 2026, founder): a client chooses ONE way for Nexeo to send its email.
 *   smtp  = sign in to a mailbox (host, port, user, password). The way that existed.
 *   relay = hand the email to a mail relay by address and port, with NO sign-in. The relay accepts it because it trusts
 *           the address of the Nexeo server, so the client's mail administrator has to allow that address first.
 * Both sets of settings are kept side by side, so switching the choice loses nothing.
 */
export type MailMode = 'smtp' | 'relay';

export interface MailSettings {
  mode: MailMode;
  host: string; port: number; user: string; pass: string; secure: boolean;
  relayHost: string; relayPort: number;
}

export function mailMode(v: string | null | undefined): MailMode {
  return String(v || '').trim().toLowerCase() === 'relay' ? 'relay' : 'smtp';
}

const portOf = (v: string | null | undefined, fallback: number): number => {
  const n = parseInt(String(v || ''), 10);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
};

export async function readMailSettings(clientNumber: string): Promise<MailSettings> {
  const g = (k: string) => getConfig(clientNumber, k);
  return {
    mode: mailMode(await g('smtp_mode')),
    host: (await g('smtp_host')) || process.env.SMTP_HOST || '',
    port: portOf((await g('smtp_port')) || process.env.SMTP_PORT, 587),
    user: (await g('smtp_user')) || process.env.SMTP_USER || '',
    pass: (await g('smtp_pass')) || process.env.SMTP_PASS || '',
    secure: ((await g('smtp_secure')) || process.env.SMTP_SECURE || 'false') === 'true',
    relayHost: ((await g('smtp_relay_host')) || '').trim(),
    relayPort: portOf(await g('smtp_relay_port'), 25),
  };
}

/** True when the chosen way has what it needs to try a send. */
export function mailConfigured(s: MailSettings): boolean {
  return s.mode === 'relay' ? Boolean(s.relayHost) : Boolean(s.host && s.user);
}

/**
 * The connection for the chosen way. Relay carries no `auth` at all, so no password is ever offered to the relay.
 * A relay given as a bare IP address cannot match a certificate name, so the certificate name is not checked for it;
 * a relay given by name is checked as usual. Encryption is still used whenever the relay offers it.
 */
export function mailTransportOptions(s: MailSettings): Record<string, any> {
  if (s.mode === 'relay') {
    if (!s.relayHost) throw new Error('IP Relay is chosen but no relay address is saved. Go to Client Configuration, Email, and enter the relay address and port.');
    const o: Record<string, any> = { host: s.relayHost, port: s.relayPort, secure: false };
    if (net.isIP(s.relayHost)) o.tls = { rejectUnauthorized: false };
    return o;
  }
  if (!s.host || !s.user) throw new Error('SMTP not configured for this client. Go to Client Configuration → Email/SMTP to set it up.');
  return { host: s.host, port: s.port, secure: s.secure, auth: { user: s.user, pass: s.pass } };
}

export async function buildClientTransporter(clientNumber: string): Promise<nodemailer.Transporter> {
  return nodemailer.createTransport(mailTransportOptions(await readMailSettings(clientNumber)) as any);
}
