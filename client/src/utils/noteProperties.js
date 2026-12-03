/**
 * DEF-540 (founder 3 Dec 2026): a note's properties as rows a person can read.
 * A property is a plain value (emails, company), or a record {value, evidence_count, updated} as Suzi's profile
 * facts are kept. The record's value is shown, with how often it was seen and when. Working data (word counts,
 * histories: objects, not sentences) is kept for Suzi and not shown; `personal.*` is never shown here.
 * A record carries `group`: what he set himself in Settings, or what was learned (founder 3 Dec 2026).
 */
const plain = (v) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const text = (v) => (Array.isArray(v) && v.every(plain) ? v.join(', ') : plain(v) ? String(v) : null);

export function propertyRows(values) {
  const rows = [];
  for (const [key, raw] of Object.entries(values ?? {})) {
    if (key.startsWith('profile.personal.')) continue;
    const isRecord = raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw;
    const shown = text(isRecord ? raw.value : raw);
    if (shown === null || shown === '') continue;
    const row = { key, value: shown };
    if (isRecord) row.group = /^profile\.(assistant|email|settings)\./.test(key) ? 'Settings (set by you)' : 'Learned';
    if (isRecord) {
      const seen = Number(raw.evidence_count) || 0;
      const day = typeof raw.updated === 'string' ? raw.updated.slice(0, 10) : '';
      const note = [seen > 0 ? `seen ${seen}×` : '', day].filter(Boolean).join(' · ');
      if (note) row.note = note;
    }
    rows.push(row);
  }
  return rows;
}
