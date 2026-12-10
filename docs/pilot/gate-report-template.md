# Phase 2 gate report

Report end: <YYYY-MM-DD>. Pilots: <n> (<a> at $15, <b> at $39). Active: <c>.

## Gate shares

| Metric                       | Group | Share   | Raw             | Threshold | Verdict   |
| ---------------------------- | ----- | ------- | --------------- | --------- | --------- |
| Second-month payment         | $15   | 60.0%   | 3/5             | ≥ 50%     | pass      |
| Workflows live at four weeks | $15   | 75.0%   | 3/4             | ≥ 70%     | pass      |
| Second-month payment         | $39   | <share> | <paid>/<active> | ≥ 50%     | <verdict> |
| Workflows live at four weeks | $39   | <share> | <live>/<judged> | ≥ 70%     | <verdict> |
| Second-month payment         | Total | <share> | <paid>/<active> | ≥ 50%     | <verdict> |
| Workflows live at four weeks | Total | <share> | <live>/<judged> | ≥ 70%     | <verdict> |

_Raw counts sit beside every share (small numbers). "undecided (within one user)" extends the pilot by four weeks rather than passing or stopping. "no data" = no active pilots / no judged workflows in the group._

## Support minutes per paying customer per month

| Group | Ongoing (the pricing gate reads this) | Setup (beside it, not counted) | Paying customers | Paying-customer months | Total ongoing | Total setup |
| ----- | ------------------------------------- | ------------------------------ | ---------------- | ---------------------- | ------------- | ----------- |
| $15   | 22.5                                  | 60.0                           | 2                | 4                      | 90            | 240         |

_Only the ongoing column feeds the pricing gate; setup is the baseline phase 3 is measured against._

## Repairs per workflow per month

| Group | Repairs | Self-applied | Approved | Workflow months | Rate |
| ----- | ------- | ------------ | -------- | --------------- | ---- |
| $15   | 2       | 1            | 1        | 9               | 0.22 |

_The total is unchanged and stays authoritative (definition untouched: approved versions after the workflow's first approval and after the pilot start); self-applied / approved split it by version provenance (`repair` with `autoApplied`), and versions with unknown provenance are listed rather than guessed._

_Feeds the phase 4 self-service repair priority._

## Run outcomes by state (scheduled runs, whole pilot)

| Group | succeeded | failed-and-notified | expired-missed | skipped-duplicate | skipped-superseded | stopped-by-user | sign-in-requested | ask-human |
| ----- | --------- | ------------------- | -------------- | ----------------- | ------------------ | --------------- | ----------------- | --------- |
| $15   | 46        | 1                   | 0              | 3                 | 1                  | 0               | 2                 | 1         |

_Every scheduled run must end in a backend-confirmed terminal state; a fat sign-in-requested / ask-human column means users are being asked for help — read it with the next section._

## Sign-in requests per site

| Account       | Site                                          | Requests |
| ------------- | --------------------------------------------- | -------- |
| a@example.com | app.example.com                               | 4        |
| b@example.com | unattributed (declared: x.example, y.example) | 2        |

_Exact attribution needs one declared site per pilot workflow; otherwise the site set is listed._

## Pilots

| Account       | Seen | Pays | Start      | Active | Paid 2nd month | Net payments | Ongoing min | Setup min | Last support entry | Workflows live/judged | Repairs | Sign-ins |
| ------------- | ---- | ---- | ---------- | ------ | -------------- | ------------ | ----------- | --------- | ------------------ | --------------------- | ------- | -------- |
| a@example.com | $15  | $15  | 2026-01-20 | yes    | yes            | 30           | 90          | 180       | 2026-02-27         | 2/3                   | 1       | 4        |

_"Last support entry" is the weekly "support log up to date" check; a stale date means minutes are missing from the numbers above._

How to produce this: `pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts` on the server (`--format csv` for the ledger).
Every column's definition: `docs/pilot/README.md` → "The definitions".
