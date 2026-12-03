/**
 * Link T64 personal wiki (founder 29 Nov 2026: "we will have 2 wiki: official wiki (current), personal wiki (new to
 * build)", "both wiki has same structure and same way to keep and retrieve the data"; hosted in Nexeo as his private
 * space; both AGREE 29 Nov as Nexeo proposed). His own life: Me, Family, Home, Vehicles, Preferences, Aims, People.
 *
 *   personal.put    {entry_id?, kind, folder, title, text?, facts?, official?} -> {entry_id, updated}
 *   personal.get    {entry_id} -> {entry} with `official` resolved to {page_id, title, excerpt} | {person_id, name} | null
 *   personal.list   {folder?, kind?, since?} -> {entries}, newest first, at most 200
 *   personal.remove {entry_id} -> {removed: true} (idempotent)
 *   personal.forget {all: true} -> {removed: n}
 *   search          searchPersonal(), behind the knowledge route's `space=personal|both`
 *   pack            packPersonal() -> personal{entries, truncated}
 *
 * PRIVATE BY CONSTRUCTION. The entries live in their own table, `wiki_personal_entries`, which only this file reads or
 * writes; none of the official wiki's readers (briefs, triage, advice, rules, scribe, WhatsApp Brain, the Drive export,
 * the Wiki screen) can see it. Every query is keyed by the signed device's own client and user: no other user, no
 * admin. Only suziAct, dayPack and the gateway routes may import this file (tests/t64Personal.test.ts).
 *
 * Overlap with the official wiki is a LINK, never a copy: `official` holds {page_id} or {person_id}, checked readable
 * by him when written; a merged note is followed to its survivor on read, a removed one reads null.
 * TEXT ONLY: pictures, face data and embeddings are refused (`bad_entry`), as for places.
 */
import crypto from 'crypto';
import prisma from '../../db/prisma';
import { looksBinary } from './suziPlaces';
import { queryTerms, excerptOf } from './suziKnowledge';

export const PERSONAL_OPS = ['personal.put', 'personal.get', 'personal.list', 'personal.remove', 'personal.forget'] as const;
export const PERSONAL_KINDS = ['person', 'place', 'thing', 'note'] as const;
export const PERSONAL_FOLDERS = ['me', 'family', 'home', 'vehicles', 'preferences', 'aims', 'people'] as const;
export const PERSONAL_LIMITS = { title: 120, text: 4000, facts: 30, factKey: 40, factValue: 500, list: 200, packEntries: 200, packBytes: 40_000, search: 5 } as const;
const ENTRY_ID = /^pe_[A-Za-z0-9-]{1,60}$/;
const FACT_KEY = /^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u;
const PUT_FIELDS = new Set(['entry_id', 'kind', 'folder', 'title', 'text', 'facts', 'official', 'device_id']);

type Result = { ok: true; item: unknown } | { ok: false; error: string; detail?: string };
const fail = (error: string, detail?: string): Result => ({ ok: false, error, ...(detail ? { detail } : {}) });
type Gate = { signatureVerified: boolean; deviceId?: string | null; idempotencyKey?: string };

export type OfficialRef = { page_id: string } | { person_id: string };
export interface PersonalEntry {
  entry_id: string; kind: string; folder: string; title: string; text: string; facts: Record<string, string>;
  official?: OfficialRef; updated_at: string;
}

class Bad extends Error {}
function text(v: unknown, field: string, max: number, required: boolean): string {
  if (v === undefined || v === null || v === '') { if (required) throw new Bad(`${field} is required`); return ''; }
  if (typeof v !== 'string') throw new Bad(`${field} must be text`);
  const s = v.trim();
  if (required && !s) throw new Bad(`${field} is required`);
  if (s.length > max) throw new Bad(`${field} is longer than ${max} characters`);
  if (looksBinary(s)) throw new Bad(`${field} looks like image or binary data; the personal wiki is text only`);
  return s;
}
function oneOf<T extends string>(v: unknown, field: string, allowed: readonly T[]): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw new Bad(`${field} is one of ${allowed.join(', ')}`);
  return v as T;
}
function facts(v: unknown): Record<string, string> {
  if (v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw new Bad('facts must be {key: text}');
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > PERSONAL_LIMITS.facts) throw new Bad(`facts has more than ${PERSONAL_LIMITS.facts} keys`);
  const out: Record<string, string> = {};
  for (const [k, raw] of entries) {
    const key = k.trim();
    if (!key || key.length > PERSONAL_LIMITS.factKey || !FACT_KEY.test(key)) throw new Bad(`facts key "${k.slice(0, 40)}" must be a short name (letters, digits, space, _ . -)`);
    if (typeof raw !== 'string' && typeof raw !== 'number' && typeof raw !== 'boolean') throw new Bad(`facts.${key} must be text`);
    out[key] = text(String(raw), `facts.${key}`, PERSONAL_LIMITS.factValue, true);
  }
  return out;
}
function officialRef(v: unknown): OfficialRef | null {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Bad('official must be {page_id} or {person_id}');
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length !== 1 || !['page_id', 'person_id'].includes(keys[0])) throw new Bad('official must be {page_id} or {person_id}');
  const id = o[keys[0]];
  if (typeof id !== 'string' || !id.trim() || id.length > 100 || !/^[A-Za-z0-9_:-]+$/.test(id)) throw new Bad(`official.${keys[0]} must be an id`);
  return keys[0] === 'page_id' ? { page_id: id } : { person_id: id };
}

/** A put, validated. `undefined` text/facts/official = keep what is stored; null/"" /{} clear. Exported for tests. */
export interface ParsedPut { entry_id: string | null; kind: string; folder: string; title: string; text?: string; facts?: Record<string, string>; official?: OfficialRef | null }
export function parsePut(a: Record<string, unknown>): ParsedPut {
  const extra = Object.keys(a).filter((k) => !PUT_FIELDS.has(k));
  if (extra.length) throw new Bad(`carries ${extra.join(', ')}; only entry_id, kind, folder, title, text, facts and official are kept`);
  let id: string | null = null;
  if (a.entry_id !== undefined && a.entry_id !== null && a.entry_id !== '') {
    if (typeof a.entry_id !== 'string' || !ENTRY_ID.test(a.entry_id)) throw new Bad('entry_id must be one Nexeo gave (pe_…)');
    id = a.entry_id;
  }
  return {
    entry_id: id,
    kind: oneOf(a.kind, 'kind', PERSONAL_KINDS),
    folder: oneOf(a.folder, 'folder', PERSONAL_FOLDERS),
    title: text(a.title, 'title', PERSONAL_LIMITS.title, true),
    ...(a.text !== undefined ? { text: a.text === null ? '' : text(a.text, 'text', PERSONAL_LIMITS.text, false) } : {}),
    ...(a.facts !== undefined ? { facts: facts(a.facts) } : {}),
    ...(a.official !== undefined ? { official: officialRef(a.official) } : {}),
  };
}

/** The id a put without entry_id gets: the same key from the same user always gives the same id (a resend is no second entry). */
export function issuedId(clientNumber: string, userId: number, idempotencyKey: string): string {
  const seed = idempotencyKey ? `${clientNumber}\u0000${userId}\u0000${idempotencyKey}` : crypto.randomUUID();
  return `pe_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32)}`;
}

const SELECT = `SELECT id, kind, folder, title, body_text, facts, official, updated_at FROM wiki_personal_entries`;
function toEntry(r: any): PersonalEntry {
  return {
    entry_id: String(r.id), kind: String(r.kind), folder: String(r.folder), title: String(r.title),
    text: String(r.body_text ?? ''), facts: r.facts && typeof r.facts === 'object' ? r.facts : {},
    ...(r.official ? { official: r.official } : {}),
    updated_at: new Date(r.updated_at).toISOString(),
  };
}

/** Is this official item one he may read? A page: his client, shared or his own. A person: his own. */
async function officialReadable(clientNumber: string, userId: number, ref: OfficialRef): Promise<boolean> {
  if ('page_id' in ref) {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT 1 FROM wiki_pages WHERE id = $1 AND client_number = $2 AND (scope = 'tenant' OR (scope = 'user' AND user_id = $3)) LIMIT 1`,
      ref.page_id, clientNumber, userId);
    return rows.length > 0;
  }
  const rows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT 1 FROM persons WHERE id = $1 AND client_number = $2 AND user_id = $3 LIMIT 1`, ref.person_id, clientNumber, userId);
  return rows.length > 0;
}

/** The official side of a link as he may read it now: a merged note is followed to its survivor; gone = null. */
export async function resolveOfficial(clientNumber: string, userId: number, ref: OfficialRef): Promise<Record<string, string> | null> {
  if ('person_id' in ref) {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, display_name FROM persons WHERE id = $1 AND client_number = $2 AND user_id = $3 LIMIT 1`, ref.person_id, clientNumber, userId);
    return rows[0] ? { person_id: String(rows[0].id), name: String(rows[0].display_name) } : null;
  }
  let id = ref.page_id;
  for (let hop = 0; hop < 4; hop += 1) {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id, title, body_markdown, status, metadata FROM wiki_pages
        WHERE id = $1 AND client_number = $2 AND (scope = 'tenant' OR (scope = 'user' AND user_id = $3)) LIMIT 1`,
      id, clientNumber, userId);
    const p = rows[0];
    if (!p) return null;
    const into = p.metadata?.mergeRecord?.into;
    if (p.status === 'superseded' && typeof into === 'string' && into) { id = into; continue; }
    if (['superseded', 'deleted'].includes(String(p.status))) return null;
    return { page_id: String(p.id), title: String(p.title), excerpt: excerptOf(String(p.body_markdown ?? ''), [], 600) };
  }
  return null;
}

export async function runPersonalOp(clientNumber: string, userId: number, op: string, a: Record<string, unknown>, gate: Gate): Promise<Result> {
  if (!gate.signatureVerified) return fail('unsigned', 'the personal wiki needs a request signed with a registered device key (T64)');

  if (op === 'personal.put') {
    let p: ParsedPut;
    try { p = parsePut(a); } catch (e) { if (e instanceof Bad) return fail('bad_entry', e.message); throw e; }
    if (p.official && !(await officialReadable(clientNumber, userId, p.official))) {
      return fail('bad_link', 'official names nothing he can read in the official wiki');
    }
    const id = p.entry_id ?? issuedId(clientNumber, userId, gate.idempotencyKey ?? '');
    const [existing] = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM wiki_personal_entries WHERE id = $1 AND client_number = $2 AND user_id = $3`, id, clientNumber, userId);
    if (p.entry_id && !existing) return fail('not_found', 'no entry with that entry_id');
    const titleKey = p.title.toLowerCase();
    const [clash] = await prisma.$queryRawUnsafe<any[]>(
      `SELECT id FROM wiki_personal_entries WHERE client_number = $1 AND user_id = $2 AND folder = $3 AND title_key = $4 AND id <> $5`,
      clientNumber, userId, p.folder, titleKey, id);
    if (clash) return fail('entry_exists', `"${p.title}" is already in ${p.folder} as ${clash.id}; send that entry_id to change it`);
    const device = gate.deviceId ? String(gate.deviceId).slice(0, 100) : null;
    if (existing) {
      await prisma.$executeRawUnsafe(
        `UPDATE wiki_personal_entries SET kind = $4, folder = $5, title = $6, title_key = $7,
            body_text = COALESCE($8, body_text), facts = COALESCE($9::jsonb, facts),
            official = CASE WHEN $10 THEN $11::jsonb ELSE official END, device_id = $12, updated_at = now()
          WHERE id = $1 AND client_number = $2 AND user_id = $3`,
        id, clientNumber, userId, p.kind, p.folder, p.title, titleKey,
        p.text ?? null, p.facts === undefined ? null : JSON.stringify(p.facts),
        p.official !== undefined, p.official ? JSON.stringify(p.official) : null, device);
      return { ok: true, item: { entry_id: id, updated: true } };
    }
    try {
      await prisma.$executeRawUnsafe(
        `INSERT INTO wiki_personal_entries (id, client_number, user_id, kind, folder, title, title_key, body_text, facts, official, device_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)`,
        id, clientNumber, userId, p.kind, p.folder, p.title, titleKey, p.text ?? '',
        JSON.stringify(p.facts ?? {}), p.official ? JSON.stringify(p.official) : null, device);
    } catch (e: any) {
      // A resend racing its first copy, or the same title written at the same moment from his other device.
      if (String(e?.message ?? '').includes('wiki_personal_entries')) return fail('entry_exists', 'the same entry was written at the same moment; read it and send its entry_id');
      throw e;
    }
    return { ok: true, item: { entry_id: id, updated: false } };
  }

  if (op === 'personal.get') {
    const id = a.entry_id;
    if (typeof id !== 'string' || !ENTRY_ID.test(id)) return fail('bad_entry', 'entry_id must be one Nexeo gave (pe_…)');
    const [r] = await prisma.$queryRawUnsafe<any[]>(`${SELECT} WHERE id = $1 AND client_number = $2 AND user_id = $3`, id, clientNumber, userId);
    if (!r) return fail('not_found', 'no entry with that entry_id');
    const e = toEntry(r);
    const official = e.official ? await resolveOfficial(clientNumber, userId, e.official) : undefined;
    return { ok: true, item: { entry: { ...e, ...(e.official ? { official } : {}) } } };
  }

  if (op === 'personal.list') {
    const where = ['client_number = $1', 'user_id = $2'];
    const params: unknown[] = [clientNumber, userId];
    try {
      if (a.folder !== undefined) { params.push(oneOf(a.folder, 'folder', PERSONAL_FOLDERS)); where.push(`folder = $${params.length}`); }
      if (a.kind !== undefined) { params.push(oneOf(a.kind, 'kind', PERSONAL_KINDS)); where.push(`kind = $${params.length}`); }
      if (a.since !== undefined) {
        const t = typeof a.since === 'string' ? Date.parse(a.since) : NaN;
        if (!Number.isFinite(t)) throw new Bad('since must be a date and time (ISO 8601)');
        params.push(new Date(t)); where.push(`updated_at > $${params.length}`);
      }
    } catch (e) { if (e instanceof Bad) return fail('bad_entry', e.message); throw e; }
    const rows = await prisma.$queryRawUnsafe<any[]>(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT ${PERSONAL_LIMITS.list}`, ...params);
    return { ok: true, item: { entries: rows.map(toEntry) } };
  }

  if (op === 'personal.remove') {
    const id = a.entry_id;
    if (typeof id !== 'string' || !ENTRY_ID.test(id)) return fail('bad_entry', 'entry_id must be one Nexeo gave (pe_…)');
    await prisma.$executeRawUnsafe(`DELETE FROM wiki_personal_entries WHERE id = $1 AND client_number = $2 AND user_id = $3`, id, clientNumber, userId);
    return { ok: true, item: { removed: true } };
  }

  if (op === 'personal.forget') {
    if (a.all !== true) return fail('bad_entry', 'personal.forget needs {all: true}');
    const n = await prisma.$executeRawUnsafe(`DELETE FROM wiki_personal_entries WHERE client_number = $1 AND user_id = $2`, clientNumber, userId);
    return { ok: true, item: { removed: Number(n) || 0 } };
  }

  return fail('unknown_op');
}

/** The pack part: his newest entries, at most 200 or about 40 KB. A read that fails leaves `personal` out. */
export async function packPersonal(clientNumber: string, userId: number): Promise<{ personal?: { entries: PersonalEntry[]; truncated: boolean } }> {
  try {
    const rows = await prisma.$queryRawUnsafe<any[]>(
      `${SELECT} WHERE client_number = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT ${PERSONAL_LIMITS.packEntries + 1}`, clientNumber, userId);
    const entries: PersonalEntry[] = [];
    let bytes = 0;
    let truncated = rows.length > PERSONAL_LIMITS.packEntries;
    for (const r of rows.slice(0, PERSONAL_LIMITS.packEntries)) {
      const e = toEntry(r);
      if (e.facts.state === 'heard_once') continue; // T70: heard once is not a fact yet
      const size = Buffer.byteLength(JSON.stringify(e));
      if (bytes + size > PERSONAL_LIMITS.packBytes) { truncated = true; break; }
      bytes += size;
      entries.push(e);
    }
    return { personal: { entries, truncated } };
  } catch { return {}; }
}

export interface PersonalHit { page_id: string; title: string; excerpt: string; updated_at: string; url: null; space: 'personal'; entry: PersonalEntry }

/** Search his entries by his words: title first, then text and facts. No model runs. */
export async function searchPersonal(clientNumber: string, userId: number, rawQuery: string): Promise<PersonalHit[]> {
  const q = rawQuery.trim().slice(0, 500);
  const terms = queryTerms(q);
  if (!terms.length) return [];
  // queryTerms keeps letters, digits and hyphens only, so nothing in a pattern needs escaping.
  const pats = terms.map((t) => `%${t}%`);
  const rows = await prisma.$queryRawUnsafe<any[]>(
    `SELECT id, kind, folder, title, body_text, facts, official, updated_at,
            (SELECT count(*) FROM unnest($3::text[]) p WHERE title ILIKE p) * 2
          + (SELECT count(*) FROM unnest($3::text[]) p WHERE body_text ILIKE p OR facts::text ILIKE p) AS hits
       FROM wiki_personal_entries
      WHERE client_number = $1 AND user_id = $2 AND COALESCE(facts->>'state', '') <> 'heard_once'
        AND EXISTS (SELECT 1 FROM unnest($3::text[]) p WHERE title ILIKE p OR body_text ILIKE p OR facts::text ILIKE p)
      ORDER BY hits DESC, updated_at DESC LIMIT ${PERSONAL_LIMITS.search}`,
    clientNumber, userId, pats,
  );
  return rows.map((r) => {
    const e = toEntry(r);
    const factLines = Object.entries(e.facts).map(([k, v]) => `${k}: ${v}`).join('\n');
    return {
      page_id: e.entry_id, title: e.title, space: 'personal' as const, url: null, updated_at: e.updated_at, entry: e,
      excerpt: excerptOf([`${e.title} (${e.kind}, ${e.folder})`, e.text, factLines].filter(Boolean).join('\n\n'), terms, 800),
    };
  });
}
