/**
 * D-352c (T66; founder 1 Dec after the first approval went to Ali only): "the approval came to me with CC, so when
 * approval granted the email should also go with same cc."
 * Pinned (suziEmail.ts):
 *  1. REPLY-ALL: an answer to an approval request (intent approve / decline / ask_detail) is drafted to the sender, with
 *     the request's other To and Cc addresses in Cc; never his own addresses, never the sender twice.
 *  2. ONLY FOR THE INTENTS: a plain reply keeps today's recipients (the sender only); he narrows by "reply in my words".
 */
import { describe, it, expect, vi } from 'vitest';
const created = vi.hoisted(() => [] as any[]);
vi.mock('../src/db/prisma', () => ({ default: {
  $queryRawUnsafe: async (sql: string) => (sql.includes('FROM feed_events') ? [{ id: 'fe1', source_id: 'm1', subject: 'Request for WFH', sender_email: 'Ali Haidar <ali@x.com>', thread_id: 'th1' }] : []),
  user: { findFirst: async () => ({ email: 'basit@x.com', integrationEmail: 'basit@x.ai' }) },
  agentAction: { create: async (a: any) => { created.push(a.data); return { id: 7 }; } },
} }));
vi.mock('../src/services/gmailService', () => ({
  readEmail: async () => ({ email: { from: 'Ali Haidar <ali@x.com>', to: 'Basit <basit@x.com>, Omar <omar@x.com>', cc: 'Aqsa <aqsa@x.com>, Ali <ali@x.com>, basit@x.ai', subject: 'Request for WFH', body: 'Please approve two days.' } }),
  getSentSamples: async () => ({ samples: [] }),
  deleteGmailDraft: async () => ({ success: true }),
}));
vi.mock('../src/services/llmRouter', () => ({ callLLM: async () => ({ text: 'Approved, take care.' }) }));
vi.mock('../src/services/suzi/suziW1', () => ({ profileOf: async () => null }));
vi.mock('../src/services/suzi/suziReplied', () => ({ replyStateOf: async () => ({ replied_at: null, reply_checked: true }) }));
vi.mock('../src/services/suzi/suziEmailSearch', () => ({ threadMessages: async () => [] }));
vi.mock('../src/services/auditLogService', () => ({ audit: async () => undefined }));
import { runEmailOp, replyAllCc } from '../src/services/suzi/suziEmail';

describe('D-352c approval answers keep everyone who was on the request', () => {
  it('REPLY-ALL: the request\'s other To and Cc go in Cc, never him, never the sender twice', async () => {
    expect(replyAllCc('Basit <basit@x.com>, Omar <omar@x.com>', 'Aqsa <aqsa@x.com>, ali@x.com', 'Ali <ali@x.com>', new Set(['basit@x.com']))).toBe('omar@x.com, aqsa@x.com');
    for (const intent of ['approve', 'decline', 'ask_detail']) {
      created.length = 0;
      const r: any = await runEmailOp('TMC-0001', 2, 'email.draft', { thread_id: 'th1', intent }, false);
      expect(r.ok).toBe(true);
      expect(r.item.to).toBe('Ali Haidar <ali@x.com>');
      expect(r.item.cc).toBe('omar@x.com, aqsa@x.com');
      expect(created[0].output.cc).toBe('omar@x.com, aqsa@x.com');
    }
  });

  it('ONLY FOR THE INTENTS: a plain reply goes to the sender only, as before', async () => {
    created.length = 0;
    const r: any = await runEmailOp('TMC-0001', 2, 'email.draft', { thread_id: 'th1' }, false);
    expect(r.ok).toBe(true);
    expect(r.item.cc).toBeNull();
    expect(created[0].output.cc).toBeUndefined();
  });
});
