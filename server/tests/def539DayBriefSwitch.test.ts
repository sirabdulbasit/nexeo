/**
 * DEF-539 — founder 3 Dec 2026: "can we stop sending email of daily brief?". The scheduled Day Brief had no switch of
 * its own: the only ways to stop it also stopped every other message, and with WhatsApp failing it went out by email
 * every morning. Pinned:
 *  1. dayBriefOn === false stops the scheduled brief; the job composes nothing (no model call) and sends nothing;
 *  2. a user who never set it keeps the brief (on by default), still gated by the opt-in and the pause;
 *  3. the settings route reports dayBriefOn (true by default) and saves it; a save without it keeps what was there.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import request from 'supertest';

const findMany = vi.fn();
const findUnique = vi.fn();
const update = vi.fn();
vi.mock('../src/db/prisma', () => ({ default: { user: { findMany: (...a: any[]) => findMany(...a), findUnique: (...a: any[]) => findUnique(...a), update: (...a: any[]) => update(...a) } } }));
vi.mock('../src/services/wiki/knowledgeModel', () => ({ externalUsersForCycle: async () => new Set<number>() }));
vi.mock('../src/utils/redisClient', () => ({ getRedis: () => null }));
vi.mock('../src/services/suzi/suziReach', () => ({ briefHandedOver: async () => false }));
const send = vi.fn();
vi.mock('../src/services/notifications/brainOutboundService', () => ({ brainContactsUser: (...a: any[]) => send(...a) }));
const answer = vi.fn();
vi.mock('../src/middleware/auth', () => ({ requireAuth: (req: any, _res: any, next: any) => { req.user = { id: 2, clientNumber: 'T' }; next(); } }));
vi.mock('../src/routes/brainAskRoutes', () => ({ answerAsBrain: (...a: any[]) => answer(...a) }));

import { dayBriefWanted, runDayBriefDispatch } from '../src/jobs/dayBriefDispatchJob';

const user = (bc: Record<string, unknown>) => ({ id: 2, clientNumber: 'T', notificationPreferences: { brain_channel: { dayBriefTime: '00:00', timezone: 'UTC', ...bc } } });

beforeEach(() => {
  findMany.mockReset(); findUnique.mockReset(); update.mockReset(); send.mockReset(); answer.mockReset();
  answer.mockResolvedValue({ answer: 'Your day: three meetings.' });
  send.mockResolvedValue({ sent: true, channelsUsed: ['email'], waMessageIds: [] });
});

describe('DEF-539 the Day Brief has its own switch', () => {
  it('dayBriefWanted: off stops it; unset keeps it; opt-in and pause still apply', () => {
    expect(dayBriefWanted({ outboundEnabled: true, dayBriefOn: false })).toBe(false);
    expect(dayBriefWanted({ outboundEnabled: true })).toBe(true);
    expect(dayBriefWanted({ outboundEnabled: true, dayBriefOn: true })).toBe(true);
    expect(dayBriefWanted({ outboundEnabled: false, dayBriefOn: true })).toBe(false);
    expect(dayBriefWanted({ outboundEnabled: true, outboundPaused: true })).toBe(false);
    expect(dayBriefWanted(undefined)).toBe(false);
  });

  it('switched off: the job composes nothing and sends nothing', async () => {
    findMany.mockResolvedValue([user({ outboundEnabled: true, dayBriefOn: false })]);
    const r = await runDayBriefDispatch();
    expect(answer).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(r.fired).toBe(0);
  });

  it('never set: the brief still goes (the default is unchanged for everyone else)', async () => {
    findMany.mockResolvedValue([user({ outboundEnabled: true })]);
    const r = await runDayBriefDispatch();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ kind: 'day_brief', userId: 2 });
    expect(r.fired).toBe(1);
  });
});

describe('DEF-539 the settings route carries the switch', async () => {
  const { default: router } = await import('../src/routes/profileRoutes');
  const app = express();
  app.use(express.json());
  app.use('/profile', router);

  it('reports on by default and off when he turned it off', async () => {
    findUnique.mockResolvedValue({ notificationPreferences: { brain_channel: { outboundEnabled: true } }, contactNumber: null });
    expect((await request(app).get('/profile/brain-channel')).body.dayBriefOn).toBe(true);
    findUnique.mockResolvedValue({ notificationPreferences: { brain_channel: { outboundEnabled: true, dayBriefOn: false } }, contactNumber: null });
    expect((await request(app).get('/profile/brain-channel')).body.dayBriefOn).toBe(false);
  });

  it('saves it, and a save without it keeps what was there', async () => {
    findUnique.mockResolvedValue({ notificationPreferences: { brain_channel: { outboundEnabled: true } } });
    await request(app).put('/profile/brain-channel').send({ dayBriefOn: false, outboundEnabled: true });
    expect(update.mock.calls[0][0].data.notificationPreferences.brain_channel.dayBriefOn).toBe(false);
    findUnique.mockResolvedValue({ notificationPreferences: { brain_channel: { outboundEnabled: true, dayBriefOn: false } } });
    await request(app).put('/profile/brain-channel').send({ outboundEnabled: true });
    expect(update.mock.calls[1][0].data.notificationPreferences.brain_channel.dayBriefOn).toBe(false);
  });
});
