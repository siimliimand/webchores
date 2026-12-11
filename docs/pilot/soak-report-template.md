# Soak evidence report

_Window: 2026-11-27 → 2026-12-11 (14 days)._

Rendered by one command (add-soak-evidence-report); every number's definition
lives in `apps/backend/src/soak/metrics.ts`, pinned by fixture tests. Attach
the Markdown to the gate report and the CSV to the ledger.

```sh
pnpm --filter @bwa/backend soak-report --since 2026-11-27 --until 2026-12-11          # Markdown
pnpm --filter @bwa/backend soak-report --since 2026-11-27 --format csv --out /tmp/soak.csv
pnpm --filter @bwa/backend soak-report --since 2026-11-27 --account pilot@example.com # one account
```

The report refuses a window that starts before the retained run data (run
logs are kept 30 days) — a late report cannot quietly undercount. With no
soak rows at all it prints `no soak records yet`.

## No-silent-failure audit

Expected runs judged: 84. Silent failures: 0 — zero silent failures: PASS.

| Workflow | Account       | Due (UTC)               | Expected-run state | Reason               |
| -------- | ------------- | ----------------------- | ------------------ | -------------------- |
| Fetch X  | a@example.com | 2026-12-03T08:00:00.000Z | expected          | no result delivered  |

_A silent failure is an expected run in the window that is neither
terminal, nor waiting with its late window still open at report time, nor
`awaiting-device`. An occurrence with no result whose late window is
still open at report time is PENDING — not yet decided either way — and is
listed separately, not judged. Withdrawn occurrences are listed separately
below the table and do not count. The pass line holds only at zero — this is the
phase 1 gate line ("zero silent failures, and here are the N occurrences"
when it fails)._

## Session lifetime per site

| Account       | Site                  | Sign-in requests | Median signed-in span | Longest signed-in span | Open spans              |
| ------------- | --------------------- | ---------------- | --------------------- | ---------------------- | ----------------------- |
| a@example.com | https://bank.example  | 3                | 6.0 d                 | 9.5 d                  | 1 (longest 4.2 d so far) |

_A span runs from the END of one sign-in wait on a site to the START of the
next sign-in request on that same site (per account — two devices of one
account share the session). A wait whose run ended `expired-missed` starts
no span. With fewer than three closed spans the median prints as "too few";
the longest is always shown. Requests with no recorded origin (the device
could not read the page) are counted in a line under the table._

_This is the Final Plan 2.7 session-lifetime table — "at least two weeks of
data for the pilot sites" is a phase 1 gate line._

## Download methods per site

| Site                  | fetch | blob-catch | watch | unknown |
| --------------------- | ----- | ---------- | ----- | ------- |
| https://bank.example  | 4     | 0          | 1     | 0       |

_A workflow that declares several (or no) sites cannot attribute its
downloads honestly: its row is prefixed `unattributed` with the declared
sites named, never guessed to one site. "unknown" counts downloads recorded
before the capture-method field existed._

_Feeds add-core-runner 10.5's per-site download-method table._

## Contacts per device per day

| Device      | Days in window | Days with contact | Contacts | Median/day | Lowest day           | Expected/day at 15 min |
| ----------- | -------------- | ----------------- | -------- | ---------- | -------------------- | ---------------------- |
| Work laptop | 14             | 12                | 1152     | 96         | 2026-11-27 (96)      | 96                     |

_The server stores one aggregate row per device per UTC day (a count — no
per-contact times exist). A median near 96 says the heartbeat ran at 15
minutes; near 48 says 30. This is decision 007's first revisit measurement;
the offline-period line below is the second._

_Offline-period emails sent in the window: 1 (a@example.com: 1)._

## CSV

`--csv` renders the same numbers as one flat table with the header
`section,item,metric,value` — audit counts and per-failure rows, per-site
session rows (spans in ms, `too-few` for the median), per-site method
counts, per-device contact rows, and the offline-email total.
