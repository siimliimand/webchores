## 1. Data

- [x] 1.1 Migration: `pilot_accounts`, `pilot_payments`, `support_log` (account-scoped, append-only)
- [x] 1.2 CLI `pilot-record.ts`: create pilot record, add payment, add correction; `support-log.ts`: add entry with bucket and half-hour rounding

## 2. Metrics

- [x] 2.1 Pure functions in `src/pilot/`: second-month payment, liveness at four weeks, support minutes by bucket per paying customer per month, repairs per workflow per month, outcomes by state, sign-in requests per site; undecided flag
- [x] 2.2 Fixture tests with synthetic accounts pinning every definition, including the scenarios in the spec
- [x] 2.3 CLI `gate-report.ts`: Markdown and CSV output, totals and per price group, raw counts beside shares, last support entry date per account

## 3. Operations

- [x] 3.1 Operator guide in `docs/pilot/` (record a pilot, log support, run the report) and the gate-report template
- [x] 3.2 Add "support log up to date" to the weekly review checklist in the implementation plan
