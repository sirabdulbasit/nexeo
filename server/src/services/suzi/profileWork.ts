/**
 * Link T67 (both AGREE 1 Dec 2026; Suzi 22:15): the pack's `profile.work`, his own work identity.
 *
 * Asked "do you know about me?", Suzi knew his tasks but not his role, department or manager: the pack never carried
 * them (DEF-534). Since D-353 his own Employee Directory record is in his People note in the Wiki; this reads it from
 * there (Wiki first), never from the integration store directly.
 *
 * Only his own note (the one carrying his sign-in address), only fields about him. Never his personnel number, phone,
 * grade or his direct reports. Every field optional; nothing known = no `work` at all.
 */
import prisma from '../../db/prisma';

export interface PackWork {
  name?: string;
  designation?: string;
  department?: string;
  business_unit?: string;
  reports_to?: string;
  department_head?: string;
  hrbp?: string;
  location?: string;
  /** YYYY-MM-DD */
  joined?: string;
  /** The integration the record came from. */
  source?: string;
  /** When his People note last changed (ISO). */
  updated_at?: string;
}

/** Pack field -> the record field (wikiBuilder keeps the integration's own field names). */
const FIELDS: Array<[Exclude<keyof PackWork, 'source' | 'updated_at' | 'joined'>, string]> = [
  ['name', 'title'],
  ['designation', 'designation'],
  ['department', 'departmentName'],
  ['business_unit', 'businessUnit'],
  ['reports_to', 'reportsTo'],
  ['department_head', 'departmentHead'],
  ['hrbp', 'hrbp'],
  ['location', 'location'],
];
const MAX = 200;
const text = (v: unknown): string | null => {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, MAX) : null;
};

/**
 * His work identity from the records on his People note. The record with the most work fields wins (one integration
 * speaks; fields are never mixed across records). Null when no record says anything about his work.
 */
export function workOf(records: unknown, updatedAt: Date | string | null): PackWork | null {
  const rows = (Array.isArray(records) ? records : []).filter((r): r is Record<string, unknown> => !!r && typeof r === 'object');
  const scored = rows.map((r) => {
    const w: PackWork = {};
    for (const [k, f] of FIELDS) { const v = text(r[f]); if (v) w[k] = v; }
    const joined = text(r.joiningDate);
    if (joined && /^\d{4}-\d{2}-\d{2}/.test(joined)) w.joined = joined.slice(0, 10);
    const n = Object.keys(w).filter((k) => k !== 'name').length;
    const source = text(r.integration);
    if (source) w.source = source;
    return { w, n };
  }).filter((s) => s.n > 0).sort((a, b) => b.n - a.n);
  if (!scored.length) return null;
  const w = scored[0].w;
  if (updatedAt) { const d = new Date(updatedAt); if (!Number.isNaN(+d)) w.updated_at = d.toISOString(); }
  return w;
}

/** His `profile.work`, or null (no note, no work record, or unreadable: the caller leaves it out). */
export async function packWork(clientNumber: string, userId: number): Promise<PackWork | null> {
  const user = await prisma.user.findFirst({ where: { id: userId, clientNumber } as any, select: { email: true } as any }) as any;
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  if (!email) return null;
  const rows = await prisma.$queryRawUnsafe<Array<{ records: unknown; at: Date }>>(
    `SELECT metadata->'properties'->'records' AS records, last_updated_at AS at FROM wiki_pages
      WHERE client_number = $1 AND user_id = $2 AND metadata->>'wiki' = '2'
        AND status NOT IN ('superseded', 'deleted', 'contradicted', 'draft')
        AND metadata->'properties'->'emails' @> jsonb_build_array($3::text)
      ORDER BY last_updated_at DESC LIMIT 1`,
    clientNumber, userId, email,
  );
  return rows[0] ? workOf(rows[0].records, rows[0].at) : null;
}
