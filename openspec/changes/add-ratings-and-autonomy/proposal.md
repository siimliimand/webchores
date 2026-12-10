## Why

The Final Plan's trust model (2.11) relies on three mechanisms that the `repair-and-autonomy` baseline specifies and nothing implements. Users rate runs. Failed and corrected runs become test cases that a new version must pass. A workflow earns quiet operation with clean runs and loses it on failure. Until these exist, notices run on a stopgap rule ("success notices for the first two runs, then off", `harden-run-correctness`), and a new version can quietly break what used to work. None of this needs AI: the repair flow does, and stays out of this change. The pilot's "repairs per workflow" gate metric also gets a device-side record to come from.

## What Changes

- **Autonomy levels on the device.** Read-only workflows use three rungs: 0 Draft, 2 Automatic with review, 3 Quiet (level 1 is for write workflows, phase 5). A newly approved workflow starts at 0. Two clean trial runs promote it to 2. Five clean runs at level 2 with no flags promote it to 3. A failed or flagged run drops it one rung. Approving a new version drops it one rung, and a version that adds a site drops it to 0. The current level is shown on the workflow's row.
- **Notices follow the level, replacing the stopgap.** Levels 0 and 2 send a notice after every run. Level 3 sends only failure, sign-in and missed-run notices. The user's "success notices on" toggle still forces them on. Attachment notices and Watch change notices keep their own always-send rules.
- **Ratings.** After a trial run or a flagged run, the side panel shows the steps with their results and asks: good, needs a fix, or wrong, with an optional note.
- **Flagging.** Any run can be flagged from the side panel, and from the web app's run history. A flag set in the web app reaches the device at its next contact and can only demote, never promote.
- **Test cases.** Every failed run, and every run rated "needs a fix" or "wrong", is saved on the device as a test case: inputs, due time, the version that ran, the outcome facts (end state, failing step, file name, type, size and SHA-256, extracted values) and what the user said was wrong.
- **Versions must pass the saved cases.** Before a new version (or a restored older one) can replace the current one, the approval screen replays it read-only against every saved case and shows the results. Approval stays blocked while any case fails. The user can retire a case on purpose (for example, a month the site no longer lists), and that is recorded.
- **History.** Ratings, flags, test-case results, promotions, demotions and retirements are recorded with their reasons and shown in the version history view.
- **Backup:** test cases, ratings and the level ride the existing workflow backup, so a restore to a new computer keeps them.

Out of scope: repair proposals, self-applying repairs and the "two failed repairs pause the workflow" rule (they need the AI drafting core and come in a later change), write-workflow levels (phase 5).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `repair-and-autonomy`: the read-only level ladder and what one rung means, what makes a run clean, how test cases are built and checked, retiring a case, and web-app flags that can only demote.
- `run-observability`: the success-notice limit is replaced by the autonomy level.
- `device-sync`: test cases, ratings and levels are part of the backup; flags travel from the web app to the device.

## Impact

- `apps/extension`: `lib/stores.ts` (autonomy, ratings, test-case stores), `host/reporting.ts` (`successNoticeDecision` reads the level), the runner hook that counts clean runs, `host/replay.ts` (replay a version with a case's inputs and due time, read-only, outside the schedule), side-panel components (level badge, rating sheet, flag action, the test-case section of the approval screen, history entries), `host/backup-sync.ts` payload.
- `apps/backend`: backup payload accepts the additive fields; a `run_flags` table plus `POST /api/v1/runs/:id/flag` (session auth); pending flags returned in the heartbeat reply, acknowledged by the device; account deletion and export cover the table.
- `apps/web`: a flag action in the run history and a level column in the workflow list.
- `apps/backend/src/pilot`: the gate report reads repairs from the device-reported history once repair exists (no change now).
- Milestone: phase 4 "Repair" groundwork (Final Plan 2.11, 2.16). Built ahead of the phase 2 gate on decision-log 008's reasoning. Runs in parallel with `add-watch-workflows`, `add-readiness-check`, `add-own-ai-drafting` and `add-billing`. It shares `host/reporting.ts` with `add-watch-workflows`, and the post-run side-panel sheet and approval screen with `add-readiness-check`: whichever lands second lets a "good" rating of a trial run count as the readiness check's trial confirmation. Its migration is renumbered when rebased.
