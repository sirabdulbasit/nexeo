# Rules — how the My Rules page works

> **Living document.** Every change to the My Rules page, to any rule store, or to how Brain
> reads rules is written here **in the same commit** (owner ruling, 13 Nov 2026). The change
> log at the bottom gets one row per change.
>
> Page: `client/src/pages/MyRulesPage.jsx` · Route: My Rules (`?subtab=<tab id>` opens a tab)

## 1. What the page is

My Rules shows every way the user steers Brain, in one place: the instructions you've given,
what Brain has learned, the risk surface they drive, and every action Brain has taken.

There are seven tabs. Six always show; the seventh, Compose Hints, shows only while legacy hints exist.

| # | Tab (id) | Who writes it | Where it is stored | Does Brain act on it? |
|---|---|---|---|---|
| 1 | Standing Instructions (`standing`) | You, in plain English | `wiki_pages`, `page_type='instruction'` | Yes: read in every answer, triage and autonomous action |
| 2 | Learned Preferences (`overlay`) | Brain (from 👎) or you | user prompt overlay | Yes: added to every chat answer and draft |
| 3 | Patterns (`patterns`) | Brain (rule miner) | `shadow_rules` | Only in ACTIVE mode |
| 4 | Risk Radar (`risk-radar`) | System, admin, or you | risk rules | Raises flags on the daily Risk Radar |
| 5 | Decisions (`decisions`) | Log of every decision | `decision_logs` | No (audit log; it feeds Patterns) |
| 6 | Delegations (`delegations`) | Log of every delegation | `delegation_logs` | No (audit log; it feeds Patterns) |
| 7 | Compose Hints (`prompts`) | You (legacy) | brief prompts | Draft replies only; being phased out |

**Precedence, highest first:** Client standing instructions → your standing instructions →
learned preferences → ACTIVE patterns. Brain is told that client rules are company policy
and win over a conflicting personal rule.

---

## 2. Standing Instructions (the main tab)

**What it is:** the rules you have given Brain directly. You type one sentence; Brain turns
it into a structured rule and follows it from then on.

### 2.1 How a rule is created
1. You type a sentence, e.g. *"Always delegate Raazia's emails to Asad"*, and press **Tell Brain** (or Enter).
2. `POST /brain/instructions {text, scope}` → `createInstructionFromText`
   (`server/src/services/knowledge/instructionService.ts`).
3. A small model (`gemini-flash` → `gemini` → `claude`) turns the sentence into:
   **kind · title · subject · condition · action · dueAt**. It must never invent a time or
   subject. If the parse fails, the rule is still saved with kind `unknown`.
4. Saved as a Wiki page (`page_type='instruction'`). Your original sentence is kept word for
   word, so Brain can quote it back. The page is embedded for search, and the per-user cache
   is cleared so the next turn sees the rule at once.
5. A toast confirms it, e.g. *"Saved personal standing rule — Brain will respect this from now on"*.

### 2.2 The six kinds
| Kind | Means | Example |
|---|---|---|
| `standing_rule` | "Always do X" | Always delegate Raazia's emails to Asad |
| `watchpoint` | "Alert me if X happens" | Alert me if anyone mentions EXIM |
| `follow_up` | Person/topic + deadline | Follow up with Fahim if no reply by Thursday |
| `scheduled` | Runs on a schedule | Send me a weekly summary every Friday 5pm |
| `todo` | One-off task for you | Call Kate next Wednesday |
| `update_request` | "Tell me when X changes" | Update me when Project 846 hits UAT |

### 2.3 Scope: Client rule vs My rule
- **My rule** (`user`): applies only to you. This is the default.
- **Client rule** (`client`): applies to every user in the tenant. Only admins can create, pause or
  archive these. The scope switch appears only for admins, and for them it defaults to
  Client. Other users see client rules marked *admin-managed*.

### 2.4 Lifecycle
| Status | Effect | How |
|---|---|---|
| `active` | Brain follows it | Default on creation |
| `paused` | Brain remembers it but does not act on it | **Pause** / **Resume** |
| `fulfilled` | A one-off is done (e.g. a todo) | Set by Brain |
| `archived` | Removed from the list | **Archive** |

> **Found and fixed 13 Nov 2026 (DEF-458).** A rule is read only while its page status is
> `active` **and** its own `metadata.status` is `active`. The hourly wiki linter
> (`wikiLinterService.ts`) relabelled every page that has no links as `orphan`, and an
> instruction has no links. So every standing instruction stopped being read within an hour of
> being saved: Brain did not follow it and this tab showed "No standing instructions yet",
> although the user's own setting still said active. The linter now leaves alone any page that
> keeps its own lifecycle. **Restored on the owner's word, 13 Nov 2026, 13:30 PKT**
> (user 2, through `updateInstructionStatus`, so the cache was cleared):
> - **Active again, read by Brain (5):** Chase delegated tasks · Follow up on non-responders ·
>   Follow up on tasks · Communication tracking instructions · Differentiate communication channels.
> - **Paused by his decision (3):** "Don't ask for confirmation for tasks which I directly
>   instruct you" and "Don't ask for confirmation" (they conflict with his ruling of the same day
>   that a rule prepares and his yes acts), and the one-off to-do "Take care of it" (August, no subject).
> - The 4 instructions of user 3 (switched off since May) were left as they were.
> - Checked after the restore: `getActiveInstructions` returns 5 (was 0), and one full linter run
>   left all 8 pages `active`.
>
> **Paused rules are listed (DEF-460, live D-227, 13 Nov 2026 13:41 PKT).** `GET /brain/instructions` asks
> `getActiveInstructions(..., {includePaused: true})`, so a paused rule shows with its "paused" pill and
> **Resume**. Brain's own reads still take active rules only. Checked live: the tab receives his 5 active
> and 3 paused instructions. (Before this, a paused rule vanished from the page with no way back.)
>
> **A typed rule that is an email rule (DEF-457, live D-224).** When a standing instruction of his own is an
> incoming-email rule ("always ignore Demo VM alerts", "always delegate Raazia's emails to Asad"), it also
> becomes the email rule Suzi's list applies (`instructionEmailRules.ts` → `ruleSet`), linked by
> `payload.suzi.instruction_id`. The value must be in his words, and a person must resolve to exactly one of his
> people; otherwise it stays an instruction to Brain only. Pause or archive turns the email rule off, active
> turns it on (a second write today: see §11 proposal 1).

### 2.5 How Brain uses it
- **Every answer and draft:** `getActiveInstructions` loads every active rule up to a ceiling of 1,000 (DEF-461 removed the old limit of 30; client rules
  first, then yours). `renderInstructionsBlock` adds them to the prompt as
  *"Standing instructions (non-negotiable)"*, with who wrote each rule and when (DEF-248). Three places use this block:
  the legacy composer, the reasoning composer and the voice context (`brainComposer.ts`,
  `brainVoiceContext.ts`).
- **Every incoming message:** `instructionMatcher.ts` checks rules of kind standing_rule,
  watchpoint, follow_up and update_request against each new message. A rule matches when its
  `subject` appears anywhere in the sender name, sender email, subject, snippet or body
  (case-insensitive). Matching aims to miss nothing, not to be exact: a match tags the item
  and Brain decides what to do with it.
- **Time-based kinds** (`scheduled`, `todo`) are fired by the cognitive engine
  (`brainCognitiveEngine.ts`), not the matcher.
- **Risk Radar** uses rules that fall due within 48 hours (the `imminence` signal).
- **Suzi** receives them in the `standing` list of the rules document (`suziRules.ts`; see §9).

---

## 3. Learned Preferences

**What it is:** one-line rules about *how* Brain should answer you, such as *"Keep answers
tight — 2–3 sentences for casual questions"*. They are added to every chat answer and draft.

- **Auto-created:** when 👎 feedback is diagnosed with the same problem **twice in 14 days**
  (`userPromptOverlayService.ts`), shown as 🤖 *Auto from 👎*.
- **Manual:** **+ Add rule** (6–240 characters), shown as ✍️ *Manual*.
- Controls: **Active/Inactive** toggle (an inactive rule is kept but not used), **Edit**,
  **Delete**, and **Reset all**, which deletes every learned preference so Brain learns again
  from new feedback.
- Each card shows how many turns used the rule.
- API: `GET/POST /brain/overlay`, `PATCH/DELETE /brain/overlay/:id`, `POST /brain/overlay/reset`.

---

## 4. Patterns (learned from your clicks)

**What it is:** rules Brain learns by watching your decisions in *My Attention*.

- The **rule miner** (`server/src/services/triage/ruleMiner.ts`) looks at the last 30 days of
  decisions and delegations, grouped by `dedup_hash` (the pattern's trigger key).
- **Modes:**
  | Mode | Threshold | Brain's behaviour |
  |---|---|---|
  | DRAFT | evidence ≥ 3 and agreement ≥ 70% | Watches only |
  | SHADOW | evidence ≥ 10 and agreement ≥ 95% | Ready; waits for you to press **Activate** |
    | ACTIVE | You activated it | **Owner's ruling, 13 Nov 2026, 17:10 PKT: a learned pattern only suggests, it never acts. What has become a rule, a delegation or a standing instruction is done by Nexeo and Suzi by themselves.** Today's code still lets an ACTIVE pattern act without asking; to change (Nexeo-Builder): Activate makes the pattern a rule (shown on My Rules as one), and a pattern that is not a rule only suggests. No pattern is ACTIVE on production today |
  | FROZEN | You froze it | Paused until you press **Unfreeze** |
- Brain never activates a pattern on its own. You press **Activate**.
- **Edit action** changes what the pattern does: Archive/Ignore · Draft reply · Delegate to… · Add to
  Open Items. Saving an edit locks the action (shown as *manual*), and the miner stops
  overriding it.
- API: `/brief/rules`, `/brief/rules/:id/{freeze,unfreeze}`, `/shadow/rules/:id/promote`.

---

## 5. Risk Radar rules

**What it is:** checks that raise a flag on your daily Risk Radar when something matches
(`server/src/services/brain/riskRadarService.ts`).

- Every rule reads one **source**: Inbox (`feed_event`, with a look-back window of 1–168 h), Open
  Items (`open_item`), or Wiki / CRM pages (`wiki_page`).
- The condition is written in JSON (`all` / `any` / `not` over `{field, op, value}`), e.g.
  `priority in [critical, high] AND age_days >= 5`.
- Each rule also has a **severity** (low/medium/high), an optional **title template** that can use `{field}`
  placeholders, and an optional **suggested action**.
- **Three groups:**
  - *System rules* ship with Nexeo. You can't delete them, but **Disable for me** turns one off for you.
  - *Tenant rules* are made by an admin and switched on or off with a checkbox.
  - *My rules* are yours: **+ Add rule**, an on/off checkbox, and **Delete**.
- Each card shows how many times the rule fired and when it last fired.
- The Radar also runs six built-in signals: stagnant criticality, decay, silence,
  imminence, CRM stagnation, contradicted pages.
- API: `/risk-rules`, `/risk-rules/:id`, `/risk-rules/system/:ruleKey/{enable,disable}`.

---

## 6. Decisions and Delegations (audit logs)

- These are logs of what happened, not rules. **Decisions** lists every `decision_log` row. **Delegations** lists every
  `delegation_log` row.
- Filters: source (Mine / Brain's / All), type, action or delegatee, date range, and search.
- **Deleting a row also removes what Brain learned from it.** One deleted row is one less piece of evidence, so a pattern can
  drop back to DRAFT. **Delete all** removes every row that matches the filters, and only works after
  you type `DELETE ALL MY DECISIONS` / `DELETE ALL MY DELEGATIONS` exactly. It cannot be undone.
- **Conflict recorded 13 Nov 2026:** this hard deletion is what the code does today. It is against product invariant 7 (cleanup is reversible) and against the Wiki keeping history (`Wiki-Knowledge.md` §0.7 standard 7). It stays as it is until decisions and delegations move into the Wiki as trail; it is not changed by the approved proposal.

---

## 7. Compose Hints (legacy, being phased out)

- These are free-text hints added to the prompt for draft replies, scoped as global, triage,
  draft_reply or delegation.
- The tab appears **only while you still have hints**. New rules belong in Standing Instructions.
- API: `/brief/prompts`.

---

## 8. Rules that exist but are NOT shown on this page

| Store | What | Where it is managed |
|---|---|---|
| `user_action_rules` (other than Suzi's email rules) | Action rules ("when X, do Y") in DRAFT → SUGGEST → AUTO mode | Through the API only: `/brain/action-rules` (`brainAskRoutes.ts`). Suzi's email rules in this store ARE shown: see the note below |
| `delegation_matrix` | Who owns which area, and who it escalates to | Elsewhere in Settings |
| Quiet hours and language | `users.notification_preferences.brain_channel` | Settings |

> **Suzi's email rules match on `sender`, `domain`, `subject` or `to` (D-320, 25 Nov 2026).** `to` (Suzi-Builder
> 25 Nov 15:17, his request for rules on mail sent to a group address such as vm@tmcltd.com) matches when the
> address is in the email's To or Cc, never the sender. **Applied today in the day pack only**, which now reads To/Cc
> for each email. The rule-forward job, the Wiki email list and `email.delegate`'s rule lookup do not pass To/Cc yet,
> so a `to` rule does not act there. Owed.
>
> **Suzi's email rules are shown (DEF-457, live D-224, 13 Nov 2026 13:04 PKT).** The Standing Instructions tab
> has an "Email rules" section (`GET /brain/instructions` → `emailRules`, from `listEmailRules`) with **Remove**,
> which is `rule.remove` (`DELETE /brain/email-rules/:id`), so the rule is gone on Suzi too. A rule read from one
> of his instructions shows once, as the instruction. Other `user_action_rules` still have no screen.
>
> **Meeting-attendance rules (F-4.2, 14 Nov 2026, Nexeo-Builder).** `rule.set` {kind: "meeting_attend", match: {by:
> organizer | attendee | title | all, value?}, attend: always | never, note?} is kept in `user_action_rules` as
> action_type `suzi_meeting_attend`, trigger 'manual', mode DRAFT, so the store's executor never fires it
> (`suzi/suziMeetingRules.ts`). Its name is one readable line, for example "Meetings organised by x@y.com: always
> take notes". The same match set again folds into the existing rule (`existing: true`). It is listed in Suzi's
> `rules.action_rules`, and it is a rule note in the Wiki, rebuilt right after rule.set and rule.remove.
> Matching (`meetingAttendFor`): title contains, case-insensitive; organizer and attendee by exact lowercase email;
> all = every event with a join link. never beats always; his single-meeting choice beats both; the oldest of two
> equal rules is reported. **Not yet on the My Rules page** (it lists email rules only): owed. Nothing reads the
> decision yet: the pack's per-event `attend` is sent only once Way A can switch transcription on.

---

## 9. How rules reach Suzi

`suziRules.ts` builds one versioned rules document for Suzi (Functional Charter row 4), with
no model involved:
`{quiet_hours, language, delegations, action_rules, standing}` plus the same content as Markdown.
Each `action_rules` row carries `kind` (14 Nov, suzi-b5, additive): the Suzi rule kind (`meeting_attend`,
`email_delegate`, `email_ignore`), else the store's action type. `mode` is the store's executor mode: Suzi's rules are
kept at DRAFT so the generic executor never fires them, while the rule itself is on (`is_active`).
`rules_version` goes up only when the content changes. Nexeo decides from its own copy
when it writes, so an outdated version number on `act` never causes a refusal. Changing these
fields changes the shared contract, so both sides must agree first (see
`NEXEO_SUZI_AGREEMENT.md`).

**When a standing instruction runs (link T41 round 9, both AGREE 23 Nov 2026 13:07 PKT; D-305).** A standing instruction
may carry one optional `schedule`: `{every: "day" | "week" | "month", on?: "mon".."sun" (week) | 1..28 (month),
at?: "HH:MM"}`, in the computer's own local time (no `at`: Suzi picks 10:00, moved if he has a meeting). It is set only
when he says when ("clear caches every Friday"), never invented. Where it lives: the instruction's Wiki page, as
`metadata.schedule` and a visible line `**Schedule:** every week on fri at 09:00 (the computer's own time)`; read by the one
reader `parseSchedule` (`services/knowledge/instructionSchedule.ts`), so a stored schedule that does not read is no
schedule. Who sets it: Suzi's `instruction.add {text, scope?, schedule?}` and the new `instruction.update {id, schedule |
null}` (the schedule only; confirmed; its author, or an admin for a company rule; a new wording is remove + add). What
Suzi reads: `rules.standing[]` carries `schedule` only on an instruction that has one, so nobody else's `rules_version`
moves. Brain sees it as "runs on his computer every …" next to the rule. Who runs it: Suzi on the Mac (only while the
Mac is on and he is not in a meeting; a run missed while it was off is done once at the next start), reported as
`operator.report` with job `scheduled`; Nexeo never runs it. **Changed 27 Nov (T50, D-330): a job with `runs_on: "nexeo"` is run by Nexeo's server; see the §10 row of 27 Nov and `Three_Roles.md` §3.4.** Not built: My Rules shows the schedule only inside the
instruction's page text, not as its own field; a schedule cannot yet be set from My Rules.

---

## 10. Change log

| Date | Change | Commit |
|---|---|---|
| 2026-11-13 | Document created from the code as it stands (no behaviour change). The §8 gap was found while writing it | (this commit) |
| 2026-11-13 | DEF-458: the hourly wiki linter no longer relabels a standing instruction as `orphan` or `stale` (it made every instruction unread within the hour). No instruction's status was changed by this commit; restoring the 12 affected ones waits for the owner | (this commit, Wiki session) |
| 2026-11-13 | DEF-458, data only (owner's decision): 5 standing instructions of user 2 restored to active and 3 paused, through `updateInstructionStatus`. Brain reads 5 instructions again (was 0). Gap recorded in §2.4: paused instructions are not listed on the tab | (this commit, Wiki session) |
| 2026-11-13 | Third outside review answered; proposal recorded in §11 (nothing built, no behaviour change) | (this commit, Wiki session) |
| 2026-11-13 | Owner approved the proposal (§11) (§4 states what the code does today and the open question on activated patterns; no behaviour changed by this commit). §6 records the deletion conflict | (this commit, Wiki session) |
| 2026-11-13 | Proposed, not built (owner's direction "all emails land in wiki and marked with rules", `Wiki-Knowledge.md` §0.12 and §0.12.1): which rule applied to an email is kept as a mark on the email's Wiki source (`rule:<id>` and what it prepared), written through the Wiki's door, and read by the briefs and Suzi from there | (this commit, Wiki session) |
| 2026-11-13 | The store for marks is built (`wikiMarks.ts`, table `wiki_source_marks`): a rule that applied to an email will be kept as a `rule` mark on the email's Wiki source, keyed by the rule's id. No rule writes a mark yet and no reader reads one; no behaviour changed | (this commit, Wiki session) |
| 2026-11-13 | Owner's direction (`Wiki-Knowledge.md` §0.13): structure first, then the Wiki is rebuilt by a re-scribe. For rules this means: the rule stores are **carried over** into rule notes, never rebuilt from a feed, because no feed holds what he typed (standing instructions, email rules, muted senders). No behaviour changed | (this commit, Wiki session) |
| 2026-11-13 | DEF-464 (platform, found by the Wiki session): a raw statement inside a database transaction ran outside it, so the "one transaction" of §11 row 1 (an instruction and its email rule, DEF-461) was not atomic wherever it used a raw statement. Fixed in `src/db/`; to be re-checked on the real database by Nexeo-Builder after D-236. No rule behaviour changed by the commit itself | 8c112b1 (Wiki session) |
| 2026-11-13 | Owner's decision (`Wiki-Knowledge.md` §0.13.5): WhatsApp is only for talking with Suzi, and instructions given there act (send or reply to an email, create or update an action item). A rule or instruction given over WhatsApp is the same rule as one typed on My Rules; WhatsApp messages themselves are not fetched as knowledge. No code changed by this row | (this commit, Wiki session) |
| 2026-11-13 | Owner's ruling 17:10 PKT: what he does or asks is learned as a pattern that only suggests next time; what has become a rule, delegation or standing instruction is done by Nexeo and Suzi by themselves (supersedes "a rule prepares; his yes acts"). §4 and §11 row 4 updated. No code changed by this row | (this commit, Wiki session) |
| 2026-11-13 | Fourth outside review answered (`Wiki-Knowledge.md` §0.15): the automatic forward and the release of a held send must re-check scope and revocation before sending; rule reads must say whether they are complete. All with Nexeo-Builder, not built; the forward job is not deployed. §2.5 no longer says 30 rules | (this commit, Wiki session) |
| 2026-11-13 | Rule notes (`Wiki-Knowledge.md` §0.13.6): every rule in the stores of §1 and §8 is also a note in the Wiki, with its kind, whether it acts by itself (learned patterns never), his words, what it applies to, and the store row it is kept in. No rule's behaviour changed: the stores still act | (this commit, Wiki session) |
| 2026-11-13 | DEF-454 (D-222): `rule.set` with the same kind and match folds into his existing rule; his 4 copies of the Demo VM ignore rule became 1 (3 turned off, not deleted) | 9fa8222 |
| 2026-11-13 | DEF-457 (D-224): Suzi's email rules shown on the Standing Instructions tab with Remove; a typed email-rule instruction also makes the email rule, linked by `instruction_id` (§2.4, §8) | c991ee2 |
| 2026-11-13 | DEF-460 (D-227): paused instructions listed with Resume (§2.4) | e535895 |
| 2026-11-13 | Text corrected after the third review (§2.4, §8, §11 row 3); no behaviour change | (this commit, Nexeo-Builder) |
| 2026-11-13 | F-2.4 automatic forward by a delegate rule, review P1-1 to P1-6 built (charter safeguards, mirror sha a0868536): only email received after the rule was set and within 7 days; recipient on his company's own domain (the client's users' domains, never a shared provider such as gmail.com); To parsed into exact mailboxes; the daily cap counted on his time-zone day; nothing goes when the count, the rules or his time zone cannot be read; a held send is re-checked at release (rule still active, he may still send). Proof: `tests/f24P1Fixes.test.ts` (13 tests; two reverted fixes each turned a test red). **Still switched OFF** (`RULE_FORWARD_ENABLED=false`); the P1-6 release check is live (D-248), P1-1 to P1-5 are not deployed. Not proven yet: concurrent ticks and a restart, a recipient change during the hold, the receipt before a 'delivered' claim | (this commit, Nexeo-Builder) |

| 2026-11-14 | F-4.2: `rule.set` kind meeting_attend (one rule per match, readable line, Wiki rule note refreshed on set and remove) and its matcher; §8 note. Not on My Rules yet | (this commit, Nexeo-Builder) |
| 2026-11-14 | `kind` added to each `rules.action_rules` row in Suzi's rules document (§9); the version goes up once because the content changed | (this commit, Nexeo-Builder) |
| 2026-11-14 | F-2.4 proofs (a)–(c) built, auto-forward still OFF: (a) one claim per message and person in the database (`agent_actions.idempotency_key`, unique), so racing ticks or a restart forward once; (b) at release, a change of the rule's person or that person's email cancels the forward (nothing goes) and queues it again for the person the rule names now; (c) a rule forward stays `sending` until Gmail's SENT label is read back, then `delivered` (the pack's `by_rule.state`), and only then is the task made. `tests/f24Proofs.test.ts` (11 tests, each safeguard mutation-checked). Known limit: a claim made just before a crash, before the draft reached Gmail, leaves that message unforwarded (fail closed) | (this commit, Nexeo-Builder) |
| 2026-11-14 | F-2.4, Suzi Master's three gaps closed (switch still OFF): `by_rule.state` also carries `failed`; a claim that never reached Gmail (crash between claim and draft) gives its key up after 10 minutes and is queued again, so it is forwarded once rather than never; a cancelled rule forward's draft is deleted from his Drafts (a send he undid keeps its draft, as before). Proof (a) run on a real Postgres (throwaway server, not prod): 2 racers → 1 Gmail draft + 1 already_forwarded; 8 racers → 1 + 7 (`tests/f24RaceRealPg.test.ts`, runs only with RACE_PG_URL) | (this commit, Nexeo-Builder) |
| 2026-11-14 | F-2.4 fence (Suzi Master's two questions on the 10-minute re-queue; switch still OFF). (1) A crash after the draft was made: a draft id the dead tick recorded is deleted when its key is given up, and the re-queue sends once. The one window left is between Gmail creating the draft and Nexeo recording its id: that draft can be left in Drafts, but it is never sent. (2) A stalled tick that wakes after the re-queue is fenced: the hold is written only under a live claim (one conditional write), and the release re-checks the claim, so it can never send. It deletes its draft and stays queued again. Proven on the throwaway Postgres with Gmail stalled or crashed after the draft (`tests/f24StallRealPg.test.ts`); both fences mutation-checked | (this commit, Nexeo-Builder) |
| 2026-11-16 | F-2.4 automatic forward switched **ON** (`RULE_FORWARD_ENABLED = true`, `jobs/ruleForwardJob.ts`) on the founder's "go ahead" in Nexeo-Builder, after the review P1 fixes and proofs (D-261 to D-263). At switch-on he had **no** email_delegate rule (only 2 email_ignore rules), so nothing forwards until he sets one through Suzi; the pack's `auto: true` and the job follow the same switch. Verified: tsc clean, full suite green. NOT verified live: a real rule forward (no rule exists yet). |
| 2026-11-16 | F-4.2 meeting rules now ACT (Way A, `services/meetings/meetAttend.ts`). An `always` meeting_attend rule switches the Meet space's own transcription ON (Meet API, `autoTranscriptionGeneration`) for his HOSTED Meets of today and tomorrow, applied by the 5-minute meet poll; a `never` rule never switches a space off. His single-meeting choice beats both: Suzi's `meeting.attend` {event_id, way:"google_transcript"} (on) and `meeting.leave` {event_id} (off: switched back OFF only if Nexeo switched it on; no record kept, reason his_choice). The pack's per-event `attend {decision, rule_id?}` is sent on his hosted Meets only: always = really switched on, never = a never rule or his leave, else ask. Spaces Nexeo switched on are listed in users.notification_preferences.meeting_assistant.nexeo_on. Verified: unit tests (10) incl. exact Meet patch mask; a read-only live read of his spaces (16 Nov 13:15) showed the API answers with his grant. NOT verified live: a real switch-on (his 15:30 meeting is the test). Still owed: the web My Rules page listing meeting rules. |
| 2026-11-16 | Wiki parts 11 and 13 (`Wiki-Knowledge.md` §0.13.8). No rule store changed and no rule is read differently. Two things that touch his word: his accept or skip of a meeting's action item is read as his word on the commitment note (skipped = dropped, accepted = his task); a commitment he keeps open in his Action Center is never closed by a later conversation. The upkeep's thresholds are settings (`wiki.orphan_days`, `wiki.stale_days`), not rules | (this commit, Wiki session) |
| 2026-11-16 | Fifth outside review (`Wiki-Knowledge.md` §0.18). No rule store changed and no rule is read differently. Kept as standing rules for the Wiki: shared words never decide that two tasks are one or that one is done (a later "done" closes a task only with a shared project and its owner present, else it is flagged for him); his word in the Action Center still wins over any reading; rules act, learned patterns only suggest | (this commit, Wiki session) |
| 2026-11-16 | DEF-492: saving an email rule (`rule.set`, new or saved again) rebuilds his rule notes at once, as removing one already did; before, a new email rule had no Wiki note until the hourly build. No rule acts differently | (this commit, Wiki session) |
| 2026-11-16 | Seventh review (`Wiki-Knowledge.md` §0.20). No rule store changed. How his word is read into the Wiki changed: every Action Center entry is a commitment note (his own, someone else's, or closed), applied to a conversation's task only when the model says it is that task, never on shared words (DEF-493, DEF-494). `rule.set` / `rule.remove`: a failed rule-note rebuild is logged and the hourly build retries; they answer "rule saved", never "Wiki synchronized" (DEF-496) | (this commit, Wiki session) |
| 2026-11-16 | Eighth review (`Wiki-Knowledge.md` §0.21). No rule store changed and no rule is read differently. New in how his word reaches the Wiki: his own word that two things are, or are not, the same overrides the model's answer and does not expire (`setSameOverride`; no screen yet). An Action Center entry is applied to a task only when two readings by the model agree it is that task | (this commit, Wiki session) |
| 2026-11-16 | F-2.4 rule forwards, four review defects closed (Nexeo-Builder). DEF-488: a forward now carries the original email's attachments (multipart Gmail draft; at most 18 MB, any left out counted in attachments_left_out), as the charter says. DEF-489: a forward is learned as "delegated" (decision delegated), never as "replied". DEF-490: the person's task is watched (metadata.watch {person, email, why, since}) and linked to the exact message (sourceRef). DEF-491 (Suzi Master AGREE): by_rule.state "sent" = accepted by Gmail and in his Sent folder (was "delivered"); "bounced" = a bounce notice carrying the forward's Message-ID reached his inbox within 30 minutes, and then the person's task is cancelled; sent_at is the field (delivered_at kept equal until 23 Nov). Verified: unit tests (attachments decoded back from the draft; bounce sweep). NOT verified live: a real rule forward with an attachment, a real bounce. |
| 2026-11-16 | Owner: *"if nexeo/suzi learn anything from me should also be part of wiki"* (`Wiki-Knowledge.md` §0.23). Learned preferences, habits, patterns and weekly reviews (`governed_brain_memories`, `user_memories`, `user_learning`, `pattern_insights`, `thought_entries`) are now `learned` notes in the Wiki, private to the user, each saying its state and "Acts by itself: no". No store changed and Brain still reads the stores; a learned thing still only suggests | (this commit, Wiki session) |
| 2026-11-16 | What Suzi learns (W-1 `profile.update`): each key is kept with its own source and cited by his profile note; an empty value means he asked her to forget it, and the line and its source are removed (D-288). Agreed with Suzi the same evening: weekly `speech.*` keys and extra `device.report.settings` keys (`Wiki-Knowledge.md` §0.23). Learned things still only suggest | (this commit, Wiki session) |
| 2026-11-17 | Learned preferences never learn from a rule's own runs (ninth review P1, DEF-506). A rule forward's decision row is written as the rule's (sessionType `rule`, actionTaken `rule:<id>`, no dedup hash); the rule miner and the triage suggester group by dedup_hash, so repeated runs of one rule cannot become evidence that he chose it. His own choices are recorded as before. Verified: unit tests. |
| 2026-11-18 | Data only: his second, differently worded ignore instruction for the "Escalation unacknowledged, Vision Matrix" emails (`cmwlx07wm…`, saved by Suzi at 14:24:32 because the emails still showed) archived by Nexeo-Builder at 14:36 PKT; the first (13:38:18, `cmwlvcrsx…`) stays active with its email rule `uar_e0c4a22f90b0`. Reversible (row kept, status archived). DEF-509: ignored emails still listed, proposed to Suzi. |
| 2026-11-23 | A standing instruction can say when it runs (link T41 round 9, both AGREE 13:07 PKT; operator session; D-305). Optional `schedule` on the instruction's Wiki page (metadata + a visible line); `instruction.add` takes it, new `instruction.update {id, schedule \| null}` changes only it (confirmed, author or admin); `rules.standing[]` carries it only where set; Brain sees it next to the rule; `operator.report` takes job `scheduled`. See §9. Verified: unit tests (`t41Schedule`, `f210DelegationsInstructions`), 5 mutations each caught. NOT verified: a real scheduled run from the Mac (Suzi's C5, by 27 Nov). |
---

## 11. Approved, not built yet (owner approved 13 Nov 2026, 13:44 PKT)

From the third outside review of the Wiki and rules. Each point was checked against the code; the full table with evidence is `Wiki-Knowledge.md` §0.11. **The owner approved all of it ("approve and doc it"). Nothing in this section is built unless its row says done.** Rows 1, 2 and 4 are built by the Nexeo-Builder session; row 5 by the Wiki session.

| # | What is wrong today | Proposed change |
|---|---|---|
| 1 | Pausing or archiving an instruction switches its email rule in a second, best-effort write (`updateInstructionStatus`); if that write fails the email rule stays on. Removing the email rule (`rule.remove`) leaves the instruction it came from active | Both rows change in one database transaction, in both directions. **BUILT 13 Nov (Nexeo-Builder, DEF-461):** `updateInstructionStatus` writes the instruction and its email rule in one `$transaction`; `rule.remove` deactivates the email rule and archives the instruction it was read from in one interactive transaction (Suzi's `rule.remove` and My Rules' Remove share it). Tests `reviewRulesItems12.test.ts`, `f2SuziEmailRules.test.ts`. **LIVE as D-228, 13 Nov 13:57 PKT, but NOT atomic until D-239:** the array-form transaction failed on the real database and flipped the email rule anyway (DEF-466); fixed with one interactive transaction on `tx`, re-checked on the real database with forced failures. |
| 2 | `getActiveInstructions` turns a database error into an empty list, and readers ask for 30, 50 or 100 rules | One governed read: the rules, or "could not be read"; no reader's own limit; nothing that needs a rule check runs by itself while rules are unavailable; Suzi's rules document keeps its last version. **BUILT 13 Nov (Nexeo-Builder, DEF-461):** `getActiveInstructions` has no reader's limit (one ceiling, 1000, logged if reached) and throws `RulesUnavailable` instead of returning `[]`; Brain's prompts (composer, voice) say "could not be read"; the auto-executor HOLDS when its veto check cannot read the rules (it used to execute); the matcher and follow-up observations run nothing; My Rules answers 503; Suzi's pack leaves `rules` out so the desktop keeps its last copy. Tests `reviewRulesItems12.test.ts`, `reviewRulesExecutorHolds.test.ts` (mutation-checked). **LIVE as D-228, 13 Nov 13:57 PKT**; checked: Brain reads his 5 active rules (paused left out), My Rules reads all 8. |
| 3 | §8 above still said the email rules have no screen (DEF-457 added it, DEF-460 lists paused rules) | **Done 13 Nov** (§2.4, §8 corrected) |
| 4 | §4 said an ACTIVE pattern "acts without asking" | **Ruled 13 Nov 17:10:** patterns only suggest; rules, delegations and standing instructions act by themselves. Code change owed (Nexeo-Builder): Activate turns a pattern into a rule. Deletion conflict of §6 stays as recorded |
| 5 | Rules live in eleven stores | One rule note per rule in the Wiki (`Wiki-Knowledge.md` §0.10), marked instruction, learned suggestion, permission or system rule; this page stays the place rules are controlled **Built 13 Nov:** every rule of these stores is now also a `rule` note in the Wiki, saying whether it acts (`Wiki-Knowledge.md` §0.13.6); the stores still do the acting |
| 2026-11-25 | D-320: Suzi email rules gain `match.by = "to"` (address in To or Cc; Suzi-Builder ask 15:17, AGREE from Nexeo the same day, additive to F-2.4); the pack's emails carry `to[]`/`cc[]`. Applied in the day pack only; the forward job, the Wiki email list and email.delegate do not pass To/Cc yet (owed). Verified: tests TO and ADDR; not exercised live | (this commit, Nexeo-Builder) |
| 2026-11-27 | D-327 (T49, both AGREE 27 Nov): `rules.delegations[]` now also holds his own delegate rules. Each row keeps `area, owner, owner_email, escalate_to` and gains `person {id, name}` or null, `source` ("company" or "rule"), and for a rule `match` and `rule_id`. Company rows come from `delegation_matrix`, which is empty for every client today. His past delegations are decisions (`pack.decisions[]`), not rules, so `rules_version` does not move on each one. D-326: his email rules now also apply to the pack's `fyi[]`. Verified: tests `d327DecisionsDelegations`, `d326FyiFacts`; a read-only run on his data gave 1 delegation row. Not verified: Suzi's board reading the new fields. |
| 2026-11-27 | D-330 (T50, both AGREE 27 Nov 10:35 PKT): a scheduled standing instruction is a **job**. `schedule` may also be `{once: "<ISO date-time>"}`. Each job has `runs_on` ("nexeo" = the server runs it in his time zone, Mac on or off; "mac" = Suzi runs it, as before; a schedule set before T50 stays "mac"), `send` ("ask", or "auto" only on his explicit words, recorded as `said`; auto is still held), `paused`, and its runs on its own Wiki page (`metadata.job.runs`, newest 20). `rules.standing[]` carries `runs_on` on a scheduled instruction. `instruction.update {id, …}` takes one of `schedule`, `runs_on`, `paused`, `send` per call; new op `job.run_now {id}`. This replaces the sentence in §9 "Nexeo never runs it": Nexeo runs `nexeo` jobs. Full description: `Three_Roles.md` §3.4. Verified: tests `t50ScheduledJobs`, `t50InstructionOps`; the claim and run-record statements were run on Postgres against a session-only copy. Not verified: a real job (he has none yet). |
| 2026-11-27 | D-331: `schedule.every` also takes `weekday` (Monday to Friday, no `on`); for a week, `on` may be a full day name and is kept as three letters. Verified: test `d331WeekdayJobId`. |
| 2026-11-27 | D-334 (T53, founder 27 Nov 16:12; both AGREE 16:25/16:26): **the chase rule.** One standing instruction of his carries `metadata.chase {days_before: 1, said, at}` on its Wiki page; it is an ordinary instruction (My Rules shows it, pause or archive stops it). While it is active, Nexeo emails a task's Lead and helpers on the last working day before the deadline, from his mailbox, with no click: the send gate accepts `gate.standing: "chase"`, set only by `chase.ts`. This is the first by-rule send besides the F-2.4 rule forward. Verified: `tests/t53Chase.test.ts` (20), the claim statement on Postgres against a session-only copy, the note's wording and three reply readings with the real model (nothing sent). Not verified: a real chase (none was due at install). Full description: `Three_Roles.md` §3.4c. |
| 2026-11-27 | D-335: how rules are read by the on-open advice changed. A standing instruction about his signature or sign-off is **not** given to the advice step (his Settings signature is the only one since D-316, and it is added by itself); the instruction itself is untouched and still listed in `rules.standing` until he archives it ("Signature for Basit emails"). Verified: test `d335AdviceBoard`. |
| 2026-11-27 | D-338 (founder 27 Nov: "signature rules will be part of Nexeo because Nexeo sends email", "whatever is configued at Nexeo", "standing rule or instructions can't be bypass configuration"): **the configured signature is the only signature.** It is his profile setting `email.signature` in his Wiki (set from Settings; today "Regards / Basit - Digital Twin"). Every email Nexeo writes ends with it: through Suzi (as since D-316) and now also Brain's own emails (`outboundIdentity.getUserEmailSignature` reads it first, uncached). No standing instruction, learned preference or memory line can change it. His two signature instructions ("Sign Basit emails 'Basit - Digital Twin'", "Signature for Basit emails" = "Basit Twin") were archived 27 Nov through the normal rule path; the earlier "Basit Twins" one was already archived. Verified: tests `outboundIdentity`, `d315SignatureTo`, `d335AdviceBoard`. Not verified: a real email from Brain's own path since the change. Suzi's memory line `memory.email_signature` ("use only the signature Basit Twin") was removed by Suzi 27 Nov 19:28:08 PKT (`profile.update`, empty value); checked on Nexeo's side: gone from the note's properties and text, and its source removed. Her memory writer refuses signatures since Suzi UAT's restart at 19:31:50 PKT (corrected by Suzi-Builder 19:32; first reported as 17:57). |
| 2026-11-27 | D-339 (T56, founder 27 Nov: email signature and Assistant settings move to Nexeo, out of SLC and SMC): the email signature is now set in **Nexeo Settings -> Assistant** (same record as D-338, his profile key `email.signature`, written from Settings as his own, `His Settings: email.signature`). It stays the only signature; no rule or instruction overrides it. Settings -> Profile no longer offers the free-text "Standing orders" box (standing instructions live in My Rules, one rule set); the box is shown only while it still holds old text, and that text is still read as before. His box was empty on 27 Nov, so nothing changed in what Brain reads. |
| 2026-11-30 | D-349 (T24 extend, Suzi-Mac-Builder 30 Nov 18:52; DEF-527): **delegate suggestions for an email read his email rules.** `GET /delegate-suggestions?email_id=` puts first the person of his `email_delegate` rule that matches the email (by sender, domain, subject or to, as the rule engine already matches), then the company delegation table by subject, then Nexeo's advice on that email, then his past delegations of the same sender. Nothing about the rules themselves changed. Verified: tests `suziDelegateSuggest` E2/E3; no live email rule exists yet for the founder, so the rule source is NOT verified live. |
| 2026-11-30 | D-350 (DEF-528): the triage system rule `system:ooo_autoreply` now takes its pattern from the one definition in `triage/autoReply.ts` (start of the subject: out of office, automatic reply, auto:, autoreply, vacation reply, OOO), the same definition that keeps automatic replies off the board. It is narrower than before ("on leave" or "on vacation" in the middle of a subject no longer matches), so such emails are judged by the model instead of being acknowledged unseen. Verified: test `d350AutoReply` A1. |
| 2026-11-30 | D-351 (T65, the founder 30 Nov 20:07 through Suzi): **a standing rule for an away delegate.** *"if person has marked any one in his email of his absence then delegate to it, otherwise it will remain delegated."* Built into the advice on a task (not stored as a rule note): the cover an out-of-office names is offered with one click (given and told); with no cover named, the task stays with the away person and nothing is raised to him. Verified live: the Tridorian task (no cover named) advises "Wait". |
