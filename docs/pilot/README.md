# Pilot instrumentation — operator guide

How the operator records pilot facts, logs support time and produces the phase 2 gate report
(`add-pilot-instrumentation`). Companions: `docs/pilot/gate-report-template.md`,
`docs/pilot/launch-report-template.md` (the launch report, `add-launch-metrics`),
`openspec/changes/add-pilot-instrumentation/`.

## Purpose

The phase 2 gate (implementation plan week 18) is decided by four numbers: second-month payment,
workflow liveness at four weeks, ongoing support minutes per paying customer per month, and repairs
per workflow per month — plus run outcomes by state and sign-in requests per site as observation
numbers. The working rule is "instrument before starting": every gate number is produced by one
command (`gate-report.ts`) from recorded data, never a spreadsheet. Three operator CLIs under
`apps/backend/scripts/` are the measurement; the definitions are fixture-tested code in
`apps/backend/src/pilot/`. Operator-only: no HTTP routes, no user-facing metrics.

## Where this runs

Everything runs on the production server over SSH, from the app dir, with the production env
(`DATABASE_URL` in `/etc/bwa/bwa.env`). The scripts talk straight to Postgres — no HTTP route, no
auth surface; `--help` touches neither the environment nor the database.

```sh
ssh siim@185.213.25.5
cd /var/www/ai-browser-automation
pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts --help
```

Conventions: `--email` matches exactly (case-sensitive) against the auth `user` table — the account
must already exist (created through the web app). Dates accept `YYYY-MM-DD` (UTC midnight) or a full
ISO instant; every printed date is `YYYY-MM-DD` (UTC). Flag errors fail before any DB connection.

## Record a pilot — `apps/backend/scripts/pilot-record.ts`

Billing is manual in phase 2: the deposit credits the first month. At conversion, record the facts
once — the price group seen, the converted price, the deposit with its date, the pilot start:

```sh
pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts create \
  --email pilot1@test.invalid --price-seen 39 --converted 39 \
  --deposit 20 --deposit-paid 2026-01-18 --start 2026-01-20 \
  --note "converted on the call"
```

- `--start` is required — the pilot start anchors every window and month count.
- `--converted` defaults to `--price-seen`; groups split by the price the pilot PAYS; price-seen stays on the record.
- `--deposit` defaults 20; `--deposit-paid` is required when the deposit is > 0.
- `create` refuses when a pilot record already exists: created once, never overwritten.

Add payments as they arrive (whole dollars, nonzero; `--paid` defaults to today UTC):

```sh
pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts add-payment \
  --email pilot1@test.invalid --amount 39 --paid 2026-02-20 --note "second month"
```

Mistakes are never edits: a correction retracts a payment with a new negative entry, then the
payment is re-entered. Both entries remain and every report sums entries — the history stays visible:

```sh
pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts add-correction \
  --email pilot1@test.invalid --payment <payment-uuid> --reason "wrong date"
pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts add-payment \
  --email pilot1@test.invalid --amount 39 --paid 2026-02-20 --note "second month, re-entered"
```

`add-correction` inserts the negative mirror (paid at now, note `correction of <id>: <reason>`) and
reminds you to re-enter; it cannot correct a correction. A negative `add-payment` is the same
mechanism by hand and requires `--note`. Payment ids come from `list --email <email>` — the full
record: every payment with its id, support totals, last support entry. Plain `list`: one line per pilot.

When a pilot cancels, mark it ended:

```sh
pnpm --filter @bwa/backend exec tsx scripts/pilot-record.ts end \
  --email pilot1@test.invalid --ended 2026-03-01
```

This is the one UPDATE in the tooling — pilot end is lifecycle, not a correction. An ended pilot
leaves the gate shares but stays in the report listing.

## Log support — `apps/backend/scripts/support-log.ts`

Two buckets, per the plan: **setup** is onboarding, building the workflow, first runs; **ongoing**
is everything after the workflow is approved and scheduled. The pricing gate reads only ongoing;
setup is logged beside it so the number behind the gate stays honest.

```sh
pnpm --filter @bwa/backend exec tsx scripts/support-log.ts add \
  --email pilot1@test.invalid --bucket ongoing --minutes 40 \
  --workflow invoice --note "schedule drifted, fixed trigger"
```

- Minutes are rounded UP to half-hour blocks: 40 min → 2 blocks (60 min), 10 min → 1 block. The
  blocks are what the report sums.
- `--workflow` is optional and matches a substring of the account's workflow clientId or name
  (case-insensitive); an ambiguous match fails and asks you to be specific.
- `--date` defaults to today (UTC). Entries are append-only; a wrong entry is retracted by a new one.

Weekly discipline: "support log up to date" is on the weekly review checklist. Check with
`list --email <email>` (`--days` defaults 14): per-bucket totals for the window plus the last entry
date — the last-entry line covers ALL history, so an entry older than the window still surfaces.
The report's per-pilot Last-support-entry column is the same check at report time.

## Run the report — `apps/backend/scripts/gate-report.ts`

One command produces every gate number. Markdown for reading, CSV (one flat table, header
`section,item,metric,value,raw,threshold,verdict`) for the ledger. `--end` anchors every window
(default now); `--out` writes to a file. Read-only; with no pilot records it prints
`no pilot records yet`.

```sh
pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts
pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts --end 2026-03-20
pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts --format csv --out /tmp/gate.csv
```

It computes, in total and per price group: gate shares (second-month payment, liveness at four weeks)
with raw counts beside every share, thresholds ≥ 50% pay / ≥ 70% live, and a verdict; support minutes
per paying customer per month (ongoing feeds the pricing gate, setup beside it); repairs per workflow
per month; run outcomes by state and sign-in requests per site; and the per-pilot listing. Shape:
`docs/pilot/gate-report-template.md`.

The launch report (`add-launch-metrics`) is the sibling command for what comes after the pilot:
the phase 3 gate per drafting route (new accounts, working Fetch workflows without our help,
pending monthly jobs, the hosted route as the gate route) and the free-plan check three months
after launch (decision 015) — the ever-paid share of active post-launch accounts against the 2%
threshold, free accounts by AI route, support minutes by plan at the time of the entry, and the
route A cost line. It prints the unpaired-devices blind spot. Shape:
`docs/pilot/launch-report-template.md`.

## The definitions

Definitions are code with tests, fixed BEFORE the pilot starts. A threshold or definition change is
a code change + test change + a decision-log line — never a spreadsheet edit. One function per
definition in `apps/backend/src/pilot/metrics.ts` (groups: `buildReport` in
`apps/backend/src/pilot/report.ts`); fixture tests in `apps/backend/tests/unit/pilot-metrics.test.ts`
pin the numbers. Thresholds: `GATE_THRESHOLDS = { secondMonthPayment: 0.5, livenessAtFourWeeks: 0.7 }`.

| Number                 | Definition                                                                                                                                                                                                                                                                                                                       | Where                                                                                        | Pinned by                                     |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Second-month payment   | Net of the account's payment entries paid at or after pilot start + 21 days reaches the converted price — the window keeps early second-month payments in, the price test keeps $39 first-month part-payments out.                                                                                                               | `metrics.ts` `hasPaidSecondMonth`                                                            | "the correction-keeps-history scenario"       |
| Liveness at four weeks | No expected run in the workflow's last four pilot weeks (28 days, clamped at pilot start) ended expired-missed or failed-and-notified, and its schedule is still registered — awaiting-device is neutral; zero in-window runs with a live schedule is live. Judged = schedule registered or at least one in-window expected run. | `metrics.ts` `isWorkflowLive`, `classifyExpectedRun`, `livenessWindow`, `isWorkflowEligible` | "One missed run"                              |
| Support minutes        | Half-hour blocks × 30 per bucket, per paying customer per month — minutes over the group's active pilots, months over its paying customers only (each started month counts, at least one).                                                                                                                                       | `metrics.ts` `supportMinutes`, `minutesToBlocks`, `accountMonths`                            | "Setup time excluded from the pricing number" |
| Repairs                | Approved versions after the workflow's FIRST approval and after the pilot start; approvals deduped to the earliest per (workflow, version) — devices duplicate them.                                                                                                                                                             | `metrics.ts` `countRepairs`                                                                  | "Setup versions are not repairs"              |
| Undecided rule         | A share within one user of its threshold on either side is undecided: extend the pilot by four weeks rather than pass or stop. Nothing to judge prints `no data`.                                                                                                                                                                | `metrics.ts` `decideShare`                                                                   | "Half pay, one user from the line"            |
| Groups                 | Every number appears for the $15 group, the $39 group and Total, split by the price the pilot PAYS (price-seen stays on the record); group metrics cover active pilots, the listing shows everyone.                                                                                                                              | `report.ts` `buildReport`                                                                    | "Groups reported separately"                  |
| Run outcomes           | Scheduled runs by terminal state within each pilot's [start, report end]; on-demand runs are not counted — that is the user exercising the product, not the schedule working.                                                                                                                                                    | `metrics.ts` `outcomesByState`                                                               | "counts scheduled runs only"                  |
| Sign-in requests       | `email_log` rows of kind `sign-in`, attributed to the account's declared sites (latest version's `doc.permissions.domains`) — exact only with one declared site, otherwise listed unattributed with the site set.                                                                                                                | `metrics.ts` `signInRequestsBySite`                                                          | "one workflow declaring one site"             |

## Data care

Three operator-only tables — `pilot_accounts`, `pilot_payments`, `support_log` (migration
`apps/backend/drizzle/0006_pretty_paibok.sql`) — are account-scoped and deleted with the account.
`add-account-data-rights` owns the deletion order: if that change is not yet merged, it must include
these three tables (whichever of the two changes merges second adds them).

Entries carry only amounts, dates, buckets, workflow references and the free-text notes the operator
typed. Support-log notes follow the privacy baseline: no page content, no credentials — the note is
for humans ("why did this need half an hour").
