## Why

The product runs on the user's own computer, in their own Chrome. When the working day ends and the computer is turned off, runs are meant to **pause** and pick up when the user comes back. That is the intended behaviour, not a failure (decision-log 006). The current contract treats it as a failure in two places:

1. **Missed-run emails fire for an intentionally switched-off computer.** The backend emails "missed" whenever no result arrives by the end of the late-run window (`device-sync`). A daily job with a few hours' window produces an email for every night or holiday week the laptop is off. People learn to ignore the email, and then it no longer warns about the real problem: a computer that was on but did not run the job.
2. **The default late-run window (2 days, decision-log 002) is shorter than a weekend.** A weekly job due on Friday evening expires before Monday morning.

There is also a correctness gap in catch-up. Every missed occurrence runs once, oldest first. That is right for jobs whose inputs depend on the due time ("previous month"). It is wrong for jobs that fetch "the current report": after a long weekend they download today's data three times, under three past dates.

## What Changes

- **Heartbeats report scheduler health.** A heartbeat alone proves Chrome is running, not that alarms exist. It carries the next due time per registered schedule, so the backend can flag a device that is online but has lost a schedule's alarm. A disabled extension sends nothing at all and still reads as offline; the offline-period email is its only net (see design).
- **Missed-run email only when the device was reachable.** The backend tells apart "the device was offline from the due time to the end of the window" (paused, quiet) from "the device was online and still produced no result" (email, as today). The device makes contact regularly while Chrome runs, so the backend can tell the two cases apart.
- **One safety-net email per offline period.** If a device that has registered schedules stays unseen for longer than the account's threshold (default 3 days) and at least one expected run has passed its window, the user gets one "your computer has been offline" email. The next one comes only after the device has been seen again. This keeps the no-silent-failure rule when a computer breaks, is stolen or is retired.
- **A "while you were away" summary on the device.** When Chrome starts after missed due times, the side panel and badge show what was caught up and what expired. It works paired and unpaired, so the local-only store build has a missed-run notice too.
- **Catch-up policy per workflow.** `trigger.catchUp`: `each` (every missed occurrence inside its window runs once, oldest first: today's behaviour) or `latest` (only the newest missed occurrence runs, and older ones end as the new terminal state `skipped-superseded`). The default is derived from the workflow: `each` when any input has a time-relative default, `latest` otherwise.
- **A default late-run window that survives a weekend.** When neither `lateRunDays` nor `lateRunHours` is set, the window is the gap to the next occurrence, capped at 7 days. This supersedes decision-log 002's 2-day default.
- Out of scope: working-hours settings (rejected, see design), a cloud browser (not planned, decision-log 006), waking a sleeping computer.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `run-scheduling`: catch-up policy per workflow; a new default late-run window.
- `device-sync`: missed-run email only for reachable devices; regular device contact; one offline-period email.
- `run-observability`: new terminal state `skipped-superseded`; a "while you were away" summary on the device.
- `workflow-schema`: the `trigger.catchUp` field and its derived default.

## Impact

- `packages/workflow-schema`: `catchUp` field, derived default, default-window function (shared by extension and backend).
- Extension: heartbeat alarm, catch-up policy in the scheduler, `skipped-superseded`, the away summary in the side panel and badge.
- Backend: device last-contact tracking on every authenticated call (`devices.lastSeenAt` exists), offline-aware missed-run detector (rework of task 9.7 of `add-core-runner`), offline-period email, reconciliation treating "awaiting device" as expected rather than as a discrepancy, the new terminal state in ingest.
- Milestones: M1.4 and M2.3 follow-up. Runs **after `add-core-runner` task group 9 and before its soak (group 10)**, so the two-week soak exercises the final semantics. Runs in parallel with `add-recorder` and `add-store-thin-build`; the store build needs the away summary for its local-only mode.
- Archive order: `add-core-runner` must be archived first. This change modifies the requirement "Missed occurrences are caught up one by one", which that change adds.
