## Why

The soak is the phase 1 gate and the critical path now (Implementation Plan, re-plan of Dec 9). `add-core-runner` 10.3–10.6 ask for numbers that nothing produces today:

- **The no-silent-failure audit** over the two-week window: every expected run has a backend-confirmed terminal state, or a waiting state while its late window is open. The reconciliation job runs continuously, but nobody can print "zero silent failures, and here are the 84 occurrences" for the gate meeting.
- **The session-lifetime table** (Final Plan 2.7, spike 4, a phase 1 gate line: "at least two weeks of data for the pilot sites"). Ingest upserts runs last-write-wins, so a run that waited for sign-in and then succeeded keeps no record of the wait. The data the table needs is overwritten.
- **The per-site download-method table** (10.5), which needs the capture method each download used.
- **Decision 007's revisit trigger** waits on two measurements: how often devices make contact while Chrome idles, and how often the offline-period email fires. Only `devices.last_seen_at` exists, so contact frequency is not measured.

The calendar time of the soak cannot be recovered later, so the measurement must exist before 10.2 starts ("instrument before starting").

## What Changes

- **Wait history.** Ingest records each waiting period of a run (`sign-in-requested` or `ask-human`) with the run's site origin, its start, and its end (the next state the run reports) in a new `run_waits` table, instead of losing it to the last-write-wins upsert. The run row itself keeps today's semantics.
- **Download method on the wire.** The step log entry of a `download` step carries the capture method that worked (`fetch`, `blob-catch`, `watch`); the backend stores it. Task 1.1 checks whether it is already sent; only the missing half is built.
- **Contact counts.** The backend keeps one counter row per device per UTC day of heartbeats received. No content, no timestamps beyond the day.
- **`pnpm soak-report --since --until [--account]`** (operator command, sibling of `gate-report`), Markdown and CSV:
  - the audit: every expected run in the window with its final state, silent failures listed by workflow and due time, and a pass/fail line;
  - the session-lifetime table per site: sign-in requests, median and longest signed-in span (time from a sign-in wait's end to the next sign-in request on that site), and how many spans are still open;
  - the download-method table per site;
  - contacts per device per day against the 15-minute cadence, and offline-period emails sent in the window.
- **Retention honesty.** Run logs are kept 30 days; the report refuses a window that starts before the oldest retained run and says so, so a late report cannot quietly undercount.

Out of scope: any device-side telemetry beyond the download method in the step log, a web-app view of these numbers, changes to reconciliation itself.

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `pilot-metrics`: the phase 1 soak gate numbers, each with a fixed definition, from one command.
- `device-sync`: ingest keeps the history of a run's waiting periods; contacts are counted per device and day.

## Impact

- `apps/backend`: migration (`run_waits`, `device_contact_days`, `step_logs.capture_method`), `src/ingest/apply.ts` (wait open/close), the heartbeat route (counter upsert), `src/soak/` (definitions, pure and fixture-tested), `scripts/soak-report.ts`, retention job (prune `run_waits` with runs).
- `apps/extension` / `packages/interpreter`: only if task 1.1 finds the capture method missing from the step log wire.
- Docs: `docs/pilot/soak-report-template.md`; `add-core-runner` 10.3/10.5/10.6 point to the command; privacy policy sentence (contact counts per day).
- Milestones: M2.5 (the no-silent-failure audit job, now printable) and the phase 1 soak gate (M3.4, `add-core-runner` group 10).
- **Runs in parallel with** `fix-save-page-visible-text` and `add-chatgpt-connector` (no shared files), and with the in-flight `add-store-thin-build`, `add-billing` and `close-pilot-hosting-gaps`. It is the only one of the three that adds a migration, so it takes the next migration number without coordination. It should land before `add-core-runner` 10.2.
