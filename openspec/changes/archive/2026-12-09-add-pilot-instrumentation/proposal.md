## Why

The phase 2 gate is decided by four numbers: second-month payment, workflow liveness at four weeks, ongoing support minutes per paying customer, and repairs per workflow per month. The implementation plan's working rule is "instrument before starting": every number a gate needs has a measurement in place before the phase begins, and phase 2 setup says the instrumentation is live from the first run. Today the backend holds runs and versions, but nothing records price groups, deposits, payments or support minutes, and no report turns the raw rows into the gate's numbers. With five to ten pilots, a hand-built spreadsheet is the likely fallback, and it is exactly where a gate number gets fudged.

## What Changes

- **Pilot record per account** (operator-only): price group seen ($15 or $39), deposit paid and date, price converted at, pilot start date, and a dated list of manual payments (billing stays manual in phase 2, per M2.4).
- **Support-minute log** (operator-only): entries in half-hour blocks with a bucket (`setup` or `ongoing`), a date, the account and an optional workflow and free-text note. Entered through a CLI script; corrections are new entries, never edits.
- **Gate report** (operator CLI, Markdown and CSV): per pilot and in total, split by price group: second-month payment, workflow liveness at four weeks, ongoing and setup support minutes per paying customer per month, repairs per workflow per month (new approved versions after the first, read from the existing approval records), run outcomes by terminal state, and sign-in requests per site.
- **Liveness is defined once, in code**: a workflow is live at four weeks if every expected run in the last four weeks of its pilot ended `succeeded`, `skipped-duplicate`, `skipped-superseded` or awaiting-device-then-delivered, and its schedule is still registered.
- Threshold flags in the report ("within one user of the threshold → undecided") follow the plan's small-numbers rule.

Out of scope: billing provider integration (phase 4), any user-facing metrics, analytics in the extension (the `privacy-compliance` baseline keeps counters on the device).

## Capabilities

### New Capabilities

- `pilot-metrics`: operator records (price group, deposit, payments, support minutes) and the gate report computed from them and from run and version data.

### Modified Capabilities

(none)

## Impact

- Backend: tables `pilot_accounts`, `pilot_payments`, `support_log` (one migration, account-scoped, deleted with the account); `src/pilot/` with pure metric functions; CLI scripts under `apps/backend/scripts/` (`pilot-record.ts`, `support-log.ts`, `gate-report.ts`) run on the server over SSH. No HTTP routes.
- Docs: a short operator guide in `docs/pilot/` and the gate-report template.
- Milestone: phase 2 setup, weeks 12 to 13 ("instrumentation live from the first run"). Runs in parallel with `close-pilot-hosting-gaps`, `add-account-data-rights`, `add-version-history-and-diff`, `add-email-file-attachments` and `add-waiting-run-stop`. Adds a migration (renumber on rebase); `add-account-data-rights` must include the three tables in its deletion order, added by whichever merges second.
