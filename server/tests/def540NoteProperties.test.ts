/**
 * DEF-540 — founder 3 Dec 2026: his "How to work with <him>" note showed "[object Object]" for all 53 properties.
 * Pinned: a {value, evidence_count, updated} record shows its value with seen-count and date; plain values and lists
 * show as before; working data (objects) and personal.* keys are not shown; nothing ever renders as [object Object].
 */
import { describe, it, expect } from 'vitest';
// @ts-ignore plain JS shared with the client
import { propertyRows } from '../../client/src/utils/noteProperties.js';

describe('DEF-540 a note\'s properties are readable', () => {
  const rows = propertyRows({
    emails: ['a@example.com', 'b@example.com'], company: 'Acme', empty: '', none: null, list0: [],
    'profile.brief.emails': { value: 'usually wants the details', evidence_count: 8, updated: '2026-12-03T12:36:29+05:00' },
    'profile.email.signature': { value: 'Regards,\nSam', evidence_count: 0, updated: '2026-12-03T07:56:12Z' },
    'profile.assistant.sleep_phrases': { value: ['thanks', 'bye'], evidence_count: 0, updated: '' },
    'profile.speech.counts': { value: { english: { ai: 1 } }, evidence_count: 218, updated: 'x' },
    'profile.personal.p1': { value: 'private', evidence_count: 1, updated: 'x' },
    records: [{ designation: 'Engineer' }],
  });
  const by = Object.fromEntries(rows.map((r: any) => [r.key, r]));
  it('records show their value, seen-count and date', () => {
    expect(by['profile.brief.emails']).toEqual({ key: 'profile.brief.emails', value: 'usually wants the details', group: 'Learned', note: 'seen 8× · 2026-12-03' });
    expect(by['profile.email.signature']).toEqual({ key: 'profile.email.signature', value: 'Regards,\nSam', group: 'Settings (set by you)', note: '2026-12-03' });
    expect(by.company.group).toBeUndefined();
    expect(by['profile.assistant.sleep_phrases'].value).toBe('thanks, bye');
  });
  it('plain values and lists as before; empties left out', () => {
    expect(by.emails.value).toBe('a@example.com, b@example.com');
    expect(by.company.value).toBe('Acme');
    expect(by.empty ?? by.none ?? by.list0).toBeUndefined();
  });
  it('working data and personal keys are not shown; nothing is [object Object]', () => {
    expect(by['profile.speech.counts']).toBeUndefined();
    expect(by['profile.personal.p1']).toBeUndefined();
    expect(by.records).toBeUndefined();
    expect(rows.every((r: any) => !String(r.value).includes('[object'))).toBe(true);
  });
});
