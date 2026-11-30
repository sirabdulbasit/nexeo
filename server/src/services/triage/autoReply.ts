/**
 * The ONE definition of an automatic reply (out of office, vacation, "Automatic reply:"), used by every path that
 * decides what reaches him: the triage system rule `system:ooo_autoreply` (systemRuleSeeder) and the Wiki emails the
 * day pack and the brief read (wikiEmails.placeOf). Founder 30 Nov 2026 (relayed by Suzi-Mac-Builder 19:33):
 * "before sharing, you (or Nexeo) should analyze it": an out-of-office was shown to him as a card, because only the
 * triage path knew this pattern (`noise-becomes-actionable`, 4th; `protection-with-two-implementations`).
 *
 * Anchored at the start of the subject, so a person's own subject that merely mentions leave or an office is not
 * taken for a machine's answer ("Ali on leave next week: cover plan" stays a real email).
 */
export const AUTO_REPLY_SUBJECT_SOURCE =
  '^\\s*(out of (the )?office|out-of-office|automatic reply|auto[- ]?reply|autoreply|auto:|vacation (reply|response)|ooo\\b)';
const AUTO_REPLY_SUBJECT = new RegExp(AUTO_REPLY_SUBJECT_SOURCE, 'i');

export function isAutoReplySubject(subject: string | null | undefined): boolean {
  return AUTO_REPLY_SUBJECT.test(String(subject ?? ''));
}

/** The subject with reply, forward and auto-reply prefixes taken off, for matching an answer to what it answers. */
export function bareSubject(subject: string | null | undefined): string {
  let s = String(subject ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  const PREFIX = /^(re|fwd?|fw|aw|wg|out of (the )?office|out-of-office|automatic reply|auto[- ]?reply|autoreply|auto|ooo)\s*:?\s+/i;
  for (let i = 0; i < 8 && PREFIX.test(s); i += 1) s = s.replace(PREFIX, '').trim();
  return s;
}
