## Context

The device decides `noticeWanted` per run (`host/reporting.ts`), currently by "first two successes per approved version, unless the toggle is on". `host/replay.ts` already replays a version read-only (recorder change). The version history view and the restore-version message exist (`add-version-history-and-diff`). The heartbeat reply already carries device instructions (schedule ownership, missing alarms), so it can carry pending flags.

## Goals / Non-Goals

**Goals:** a workflow that has proved itself goes quiet; one that fails or is flagged speaks up again; a new version cannot silently undo a fix; every level change can be explained.

**Non-Goals:** AI repair, write-step levels, server-side autonomy decisions.

## Decisions

1. **The level is device state, not document content.** It is earned by this workflow on this device, so it lives in `chrome.storage.local` per workflow (`{ level, cleanStreak, since, reason }`) and rides the backup. It is not part of the workflow document, so a server-supplied document cannot claim a level. A workflow restored from backup and approved on a new device keeps the backed-up level (it is not a new workflow); only the backup written by a device can carry a level, and the restore never raises it.

2. **The read-only ladder is 0 → 2 → 3, and "one level" means one rung.** Level 1 (supervised) has no meaning without write steps (Final Plan 2.11 table). A failure at 3 returns to 2, and a failure at 2 returns to 0. A version adding a site resets to 0, because a new site is new trust.

3. **Clean run.** Terminal `succeeded`, not flagged, not rated "needs a fix" or "wrong", and no `ask_human` pause. Locator-fallback warnings do not make a run unclean: they are early signals, not errors, and are logged already. `skipped-*`, `expired-missed` and `stopped-by-user` runs neither count nor demote: the computer being off is not the workflow's fault (decision-log 006).

4. **Trial runs at level 0 are ordinary runs that ask for a rating.** Scheduled runs at level 0 are allowed, because approval already gates running. The side panel asks for a rating after each one. Two clean runs are needed, and an unrated succeeded run counts as clean after 24 hours: silence is not a flag, and requiring a click would keep busy users at level 0 forever.

5. **Test case = inputs + outcome facts + verdict.** A failed run's case expects the new version to succeed on the same inputs. A "wrong" or "needs a fix" case also expects the replay not to reproduce the flagged fingerprint (file SHA-256, or the extracted values the user marked wrong). A user who answers "it should have stopped" turns the case into "the replay must not succeed". At most 10 active cases per workflow: the oldest passing case is retired automatically, and that is recorded.

6. **The gate runs at approval time on the device.** The approval screen starts one replay per active case (sequentially, through the queue, so the one-run-at-a-time rule holds) and shows a result per case. "Approve" stays disabled while a case fails or is still running. Restoring an older version goes through the same gate. Replays never send notices, never count as clean runs and never touch the seen-items store or idempotency records.

7. **Web-app flags only demote.** `POST /api/v1/runs/:id/flag` stores a row. The heartbeat reply lists unacknowledged flags, and the device applies each one (demote one rung, open a rating prompt) and acknowledges it. A server-side flag that names a run the device does not know is acknowledged and ignored. Since a flag can only lower trust, a compromised server gains nothing by sending flags.

8. **Notices.** `successNoticeDecision` becomes: toggle on → true; attachment or Watch change → true; level 0 or 2 → true; level 3 → false. The "first two per version" counter is removed. A new version drops a rung anyway, so notices resume after an update as before.

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `repair-and-autonomy` | Ratings create test cases that gate versions; autonomy earned in levels and lost on failure; autonomy changes leave a record | A failed step offers repair or hand-over; a repair applies itself only under tight conditions; a chronically breaking workflow pauses (all need the drafting core) |
| `run-observability` | Success notices follow the level | — |
| `device-sync` | Backup of test cases (Final Plan 2.12 data objects: test case, rating) | — |
| `pilot-metrics` | — | Repairs per workflow from device history (needs repair) |

## Risks / Trade-offs

- [Test-case replays are slow (an automation window per case)] → 10-case cap; results cached per (version, case) so reopening the approval screen does not replay again.
- [A site that removed old months blocks every new version] → explicit retire action, recorded with the reason in the history.
- [Users never rate, so workflows sit at level 0] → the 24-hour "silence counts as clean" rule; level 0 still runs on schedule.

## Migration Plan

Existing workflows start at level 2 with a clean streak of 0, which matches their current notice behaviour as closely as possible (they notify every run until they earn quiet). One additive migration (`run_flags`). Backup fields are optional, so older payloads still restore.
