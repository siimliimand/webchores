## 1. Device state

- [x] 1.1 Stores for autonomy level, ratings and test cases in `lib/stores.ts`; existing workflows start at level 2 with a clean streak of 0
- [x] 1.2 Level engine (pure): clean-run rule, promotions (2 trial → 2, 5 clean → 3), one-rung demotion, site-added reset, history events with reasons; unit tests for every transition
- [x] 1.3 Runner hook: feed terminal states into the level engine; the 24-hour unrated-counts-as-clean rule

## 2. Notices

- [x] 2.1 `successNoticeDecision` reads the level; remove the first-two counter; keep the toggle, attachment and Watch rules; tests

## 3. Ratings, flags and test cases

- [x] 3.1 Rating sheet after trial and flagged runs (steps with results, good / needs a fix / wrong, note); flag action on every run row
- [x] 3.2 Test-case capture from failed and rated runs (inputs, due time, version, outcome facts, verdict); 10-case cap with recorded auto-retire
- [x] 3.3 Replay against a case with `host/replay.ts` (no notices, no seen-items or idempotency writes, no clean-run count); verdict evaluation; per (version, case) result cache

## 4. Version gate

- [x] 4.1 Approval screen test-case section: run all active cases, per-case result, Approve disabled while any fails or runs; explicit retire with reason
- [x] 4.2 Restore-version goes through the same gate; e2e on the fixture portal: a version that breaks the October row fails the saved case and cannot be approved

## 5. Backend and web app

- [x] 5.1 Backup payload carries level, ratings and cases (additive); restore brings them back
- [x] 5.2 Migration `run_flags`; `POST /api/v1/runs/:id/flag` (session auth, own runs only); pending flags in the heartbeat reply; device acknowledgement; deletion and export cover the table
- [x] 5.3 Web app: flag action in run history, level column in the workflow list
- [x] 5.4 Device applies server flags as demote-only; tests that an unknown run id is acknowledged and ignored, and that no server message can promote

## 6. History

- [x] 6.1 Version history view shows ratings, flags, case results, retirements, promotions and demotions with reasons
