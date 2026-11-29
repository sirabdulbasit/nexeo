/**
 * Link T63 places (founder 29 Nov 2026: "Suzi-Mob (on dock only) there should be exploration mode where it will analyze
 * the surroundings, understand the objects and things and analyze where she is, office, home or anything else, and she
 * may ask questions to understand the place"; he agreed "ok go ahead" that pictures and other people's faces stay on the
 * phone and places, people and things go to his Nexeo Wiki AS TEXT; both AGREE 29 Nov with Nexeo's three changes).
 *
 *   place.put    {place_id?, name, kind, description?, things?:[{name, where?}], people?:[{name, where?}], learned_from?}
 *                -> {place_id, updated}. Upsert by place_id; without one, Nexeo issues `pl_…` (the same idempotency_key
 *                gives the same id, so a resend never makes a second place).
 *   place.list   {} -> {places:[{place_id, name, kind, description, things, people, learned_from, updated_at}]},
 *                newest first, at most 50.
 *   place.remove {place_id} -> {removed: true}; idempotent.
 *
 * All signed; his own places only. Each place is ONE Wiki record (`record`, details.type `place`, id `place:<place_id>`),
 * kept in Nexeo even for a Client Owned Data user (it is learning about him: knowledgeModel.sourceStaysInNexeo).
 * TEXT ONLY, enforced here: anything that looks like an image or binary data, or is over the limits, is `bad_place`.
 */
import crypto from 'crypto';
import prisma from '../../db/prisma';

export const PLACE_OPS = ['place.put', 'place.list', 'place.remove'] as const;
export const PLACE_LIMITS = { name: 120, where: 120, kind: 40, description: 2000, items: 50, list: 50 } as const;
const LEARNED_FROM = new Set(['exploration', 'conversation']);
const PLACE_ID = /^pl_[A-Za-z0-9-]{1,60}$/;

type Result = { ok: true; item: unknown } | { ok: false; error: string; detail?: string };
const fail = (error: string, detail?: string): Result => ({ ok: false, error, ...(detail ? { detail } : {}) });
type Gate = { signatureVerified: boolean; deviceId?: string | null; idempotencyKey?: string };

export interface PlaceItem { name: string; where?: string }
export interface Place {
  place_id: string; name: string; kind: string; description: string; things: PlaceItem[]; people: PlaceItem[];
  learned_from: string; updated_at?: string;
}

/** An image or binary payload hiding in a text field: a data: URL, or a long run with no spaces that reads as base64. */
export function looksBinary(s: string): boolean {
  return /data:[a-z]+\/[a-z0-9.+-]+;base64,/i.test(s) || /[A-Za-z0-9+/=_-]{200,}/.test(s) || /[\u0000-\u0008\u000e-\u001f]/.test(s);
}

class Bad extends Error {}
function text(v: unknown, field: string, max: number, required: boolean): string {
  if (v === undefined || v === null || v === '') { if (required) throw new Bad(`${field} is required`); return ''; }
  if (typeof v !== 'string') throw new Bad(`${field} must be text`);
  const s = v.trim();
  if (required && !s) throw new Bad(`${field} is required`);
  if (s.length > max) throw new Bad(`${field} is longer than ${max} characters`);
  if (looksBinary(s)) throw new Bad(`${field} looks like image or binary data; places are text only`);
  return s;
}
function items(v: unknown, field: string): PlaceItem[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new Bad(`${field} must be a list`);
  if (v.length > PLACE_LIMITS.items) throw new Bad(`${field} has more than ${PLACE_LIMITS.items} entries`);
  return v.map((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw new Bad(`${field}[${i}] must be {name, where?}`);
    const o = x as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => k !== 'name' && k !== 'where');
    if (extra.length) throw new Bad(`${field}[${i}] carries ${extra.join(', ')}; only name and where are kept`);
    const name = text(o.name, `${field}[${i}].name`, PLACE_LIMITS.name, true);
    const where = text(o.where, `${field}[${i}].where`, PLACE_LIMITS.where, false);
    return where ? { name, where } : { name };
  });
}

/** Validates a place.put; throws Bad with the reason. Exported for tests. */
export function parsePlace(a: Record<string, unknown>, idempotencyKey = ''): Place {
  let id = a.place_id;
  if (id !== undefined && id !== null && id !== '') {
    if (typeof id !== 'string' || !PLACE_ID.test(id)) throw new Bad('place_id must be one Nexeo gave (pl_…)');
  } else {
    id = `pl_${idempotencyKey ? crypto.createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 32) : crypto.randomUUID()}`;
  }
  const learned = a.learned_from === undefined ? 'exploration' : String(a.learned_from);
  if (!LEARNED_FROM.has(learned)) throw new Bad('learned_from is "exploration" or "conversation"');
  return {
    place_id: id as string,
    name: text(a.name, 'name', PLACE_LIMITS.name, true),
    kind: text(a.kind, 'kind', PLACE_LIMITS.kind, true).toLowerCase(),
    description: text(a.description, 'description', PLACE_LIMITS.description, false),
    things: items(a.things, 'things'),
    people: items(a.people, 'people'),
    learned_from: learned,
  };
}

/** The readable text the Wiki keeps (what Brain and Suzi read). */
export function placeText(p: Place): string {
  const list = (xs: PlaceItem[]) => xs.map((x) => (x.where ? `${x.name} (${x.where})` : x.name)).join('; ');
  return [
    `${p.name} — ${p.kind}`,
    p.description,
    p.things.length ? `Things: ${list(p.things)}` : '',
    p.people.length ? `People: ${list(p.people)}` : '',
    `Learned from ${p.learned_from}.`,
  ].filter(Boolean).join('\n');
}

export async function runPlaceOp(clientNumber: string, userId: number, op: string, a: Record<string, unknown>, gate: Gate): Promise<Result> {
  if (!gate.signatureVerified) return fail('unsigned', 'places need a request signed with a registered device key (T63)');

  if (op === 'place.put') {
    let p: Place;
    try { p = parsePlace(a, gate.idempotencyKey ?? ''); } catch (e) {
      if (e instanceof Bad) return fail('bad_place', e.message);
      throw e;
    }
    const { saveSource } = await import('../wiki/wikiSources');
    const r = await saveSource({
      clientNumber, userId, kind: 'record', externalId: `place:${p.place_id}`,
      title: `Place: ${p.name}`, occurredAt: new Date(), asOf: new Date(), body: placeText(p),
      details: {
        type: 'place', place_id: p.place_id, name: p.name, kind: p.kind, description: p.description,
        things: p.things, people: p.people, learned_from: p.learned_from,
        device_id: gate.deviceId ? String(gate.deviceId).slice(0, 60) : null,
      },
    });
    return { ok: true, item: { place_id: p.place_id, updated: !r.created } };
  }

  if (op === 'place.list') {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT details, updated_at FROM wiki_sources
        WHERE client_number = $1 AND user_id = $2 AND kind = 'record' AND details->>'type' = 'place'
        ORDER BY updated_at DESC LIMIT ${PLACE_LIMITS.list}`,
      clientNumber, userId,
    );
    const places: Place[] = rows.map((r) => {
      const d = r.details ?? {};
      return {
        place_id: String(d.place_id ?? ''), name: String(d.name ?? ''), kind: String(d.kind ?? ''),
        description: String(d.description ?? ''), things: Array.isArray(d.things) ? d.things : [],
        people: Array.isArray(d.people) ? d.people : [], learned_from: String(d.learned_from ?? ''),
        updated_at: r.updated_at ? new Date(r.updated_at).toISOString() : undefined,
      };
    });
    return { ok: true, item: { places } };
  }

  if (op === 'place.remove') {
    const id = a.place_id;
    if (typeof id !== 'string' || !PLACE_ID.test(id)) return fail('bad_place', 'place_id must be one Nexeo gave (pl_…)');
    const { removeSource, sourceId } = await import('../wiki/wikiSources');
    await removeSource({ clientNumber, userId }, sourceId(clientNumber, userId, 'record', `place:${id}`));
    return { ok: true, item: { removed: true } };
  }

  return fail('unknown_op');
}
