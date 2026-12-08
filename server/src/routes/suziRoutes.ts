/**
 * Suzi desktop (DEF-370) — Settings → Suzi desktop in Nexeo web.
 *
 *   POST   /suzi/api-key       { validityDays: 7|30|90|'never' } → { apiKey, keyPrefix, expiresAt, validityDays, serverUrl, connectLink }
 *                               the signed-in person's OWN key (each user gets a different one), shown once
 *   GET    /suzi/devices       → { devices: [...] }   that person's connected computers
 *   DELETE /suzi/devices/:id   → { ok: true }         disconnect one of THEIR computers
 *
 * The owner (user id, clientNumber, display name) comes from req.user only;
 * anything in the body or query is ignored (tenant authority, DEF-179).
 * Agent tokens are refused: a key must belong to a person.
 */
import { Router, Request, Response, NextFunction } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { requireAuth } from '../middleware/auth';
import {
  SUZI_KEY_VALIDITY_DAYS, SuziGatewayError, SuziNotConfiguredError, createApiKey, createStartKey, disconnectDevice, listDevices,
  type SuziKeyValidity, type SuziOwner,
} from '../services/suzi/gatewayAdminClient';
import { copyAppKeysToClient, hearStatus, setClientHear, setClientSpeechKeys, speechKeyStatus } from '../services/suzi/suziDeviceKeys';
import { INSTALLER_OS, InstallerUnavailable, installerInfo, issueLink, type InstallerOs } from '../services/suzi/suziInstaller';

const router = Router();
router.use(requireAuth);
router.use((req: Request, res: Response, next: NextFunction) => {
  const user = (req as any).user;
  if (user?.isAgent) {
    res.status(403).json({ error: 'Suzi desktop needs a signed-in person, not an agent token' });
    return;
  }
  if (!user?.id || !user?.clientNumber) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }
  next();
});

const keyLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => req.user?.id?.toString() || ipKeyGenerator(req),
  message: { error: 'Too many API keys. Please try again in a minute.' },
});

function ownerOf(req: Request): SuziOwner {
  const user = (req as any).user;
  return { userId: user.id, clientNumber: user.clientNumber, displayName: user.name || user.email || `User ${user.id}` };
}

function fail(res: Response, err: unknown): void {
  if (err instanceof SuziNotConfiguredError) {
    res.status(503).json({ error: 'Suzi desktop is not set up on this server yet' });
  } else if (err instanceof SuziGatewayError) {
    res.status(err.status).json({ error: err.message });
  } else {
    res.status(500).json({ error: 'Something went wrong' });
  }
}

router.post('/api-key', keyLimiter, async (req: Request, res: Response) => {
  const raw = req.body?.validityDays ?? 30;
  const validityDays = raw === 'never' ? 'never' : Number(raw);
  if (!SUZI_KEY_VALIDITY_DAYS.includes(validityDays as SuziKeyValidity)) {
    res.status(400).json({ error: 'Validity must be 7, 30 or 90 days, or never' });
    return;
  }
  // Round 6: a lead key (gets new builds first and moves the lead on the master) is asked for explicitly and only an SA
  // user may make one (charter C1). Opt-in, so an SA making a key for another computer never moves the lead by accident.
  const lead = req.body?.lead === true;
  if (lead && (req as any).user?.userType !== 'SA') {
    res.status(403).json({ error: 'Only a super admin can make a lead key' });
    return;
  }
  try {
    res.json(await createApiKey(ownerOf(req), validityDays as SuziKeyValidity, { lead }));
  } catch (err) {
    fail(res, err);
  }
});

router.get('/devices', async (req: Request, res: Response) => {
  try {
    res.json({ devices: await listDevices(ownerOf(req)) });
  } catch (err) {
    fail(res, err);
  }
});

// Link T30: the current installer for each system, straight from Suzi Master (version, size, sha256), and a
// short-lived download link. available:false = Suzi Master has none yet ("not available yet").
router.get('/installers', async (_req: Request, res: Response) => {
  const out: Record<string, unknown> = {};
  for (const os of INSTALLER_OS) {
    try {
      const info = await installerInfo(os);
      out[os] = info ? { available: true, ...info } : { available: false };
    } catch (err) {
      out[os] = { available: false, error: err instanceof InstallerUnavailable ? err.message : 'Something went wrong' };
    }
  }
  res.json(out);
});

router.post('/installers/:os/link', keyLimiter, (req: Request, res: Response) => {
  const os = String(req.params.os ?? '') as InstallerOs;
  if (!(INSTALLER_OS as readonly string[]).includes(os)) { res.status(400).json({ error: 'os is macos, windows or android' }); return; }
  const { token, expiresAt } = issueLink(os);
  res.json({ url: `/api/v1/suzi/download/${token}`, expiresAt });
});

// Link T71 (founder 3 Dec 2026: "NMC should be plug n play with using key generated from Nexeo"). One start key for the
// signed-in person: one use, 10 minutes. Shown once as text and as a code to scan; nothing of it is kept here.
router.post('/start-key', keyLimiter, async (req: Request, res: Response) => {
  try {
    const k = await createStartKey(ownerOf(req));
    const lib = 'qrcode'; // no types installed for it; loaded by name
    const m: any = await import(lib);
    const QRCode = m.default ?? m;
    const qr = await QRCode.toDataURL(k.startLink, { margin: 1, width: 240 }).catch(() => null);
    res.json({ ...k, qr });
  } catch (err) {
    fail(res, err);
  }
});

// T71: the speech keys the client's devices use directly with Google. GET says what is set, never a key.
const mayConfigure = (req: Request) => ['SA', 'AD'].includes((req as any).user?.userType);
router.get('/speech-keys', async (req: Request, res: Response) => {
  try {
    const clientNumber = ownerOf(req).clientNumber;
    res.json({ keys: await speechKeyStatus(clientNumber), hear: await hearStatus(clientNumber), canEdit: mayConfigure(req) });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/speech-keys', keyLimiter, async (req: Request, res: Response) => {
  if (!mayConfigure(req)) { res.status(403).json({ error: 'Only an admin can change the speech keys' }); return; }
  try {
    const clientNumber = ownerOf(req).clientNumber;
    const b = req.body ?? {};
    const out = b.copyFromApp === true
      ? await copyAppKeysToClient(clientNumber)
      : await setClientSpeechKeys(clientNumber, { stt: b.stt, tts: b.tts, chirp: b.chirp });
    if (!out.ok) { res.status(400).json({ error: out.error }); return; }
    // The hearing key (Gemini) and its model: the client's own only, saved beside the speech keys.
    if (b.copyFromApp !== true && (typeof b.hear === 'string' || typeof b.hearModel === 'string')) {
      const h = await setClientHear(clientNumber, { key: b.hear, model: b.hearModel });
      if (!h.ok) { res.status(400).json({ error: h.error }); return; }
    }
    res.json({ keys: await speechKeyStatus(clientNumber), hear: await hearStatus(clientNumber), canEdit: true });
  } catch (err) {
    fail(res, err);
  }
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.delete('/devices/:id', async (req: Request, res: Response) => {
  const id = String(req.params.id ?? '');
  if (!UUID.test(id)) {
    res.status(400).json({ error: 'Invalid device id' });
    return;
  }
  try {
    await disconnectDevice(ownerOf(req), id);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err);
  }
});

export default router;
