# Launch report — phase 3 gate and free-plan check

Report end: <YYYY-MM-DD>. New accounts since (`--since`): <YYYY-MM-DD> — <n> in the period. Launch date: <YYYY-MM-DD> (decision 015 target: 2027-01-12 — a target, not a commitment; it moves with the actual public launch). Pilot accounts: excluded from every number below.

## Phase 3 gate — per drafting route

| Route               | New accounts | Working without help | Share   | Threshold | Verdict      |
| ------------------- | ------------ | -------------------- | ------- | --------- | ------------ |
| hosted (gate route) | 8            | 6                    | 75.0%   | ≥ 7 of 10 | <verdict>    |
| paste               | <n>          | <n>                  | <share> | —         | — (own rate) |
| own-key             | <n>          | <n>                  | <share> | —         | — (own rate) |
| connector           | <n>          | <n>                  | <share> | —         | — (own rate) |
| Total               | <n>          | <n>                  | <share> | —         | —            |

_The hosted route is the gate route (decision 011: the phase 3 gate is measured on the hosted route); the other routes report their own rate. Working = a fetch workflow whose first approved version has source `ai` with at least one succeeded scheduled run within 14 days of that approval — scheduled runs only; on-demand and trial runs do not count. Without our help = no setup-bucket support minutes logged for the account before that success; ongoing-bucket minutes do not disqualify. An account with working workflows on two routes counts once per route and once in Total. "undecided (within one account)" = within one account of the 7-of-10 threshold on either side — the same rule as the phase 2 gate; it extends the phase rather than passing or stopping. "no data" = no new accounts in the period / no decided accounts on the route._

## Pending — monthly workflows first due after the 14-day window

| Account       | Route  | Workflow | Approved   | First due  |
| ------------- | ------ | -------- | ---------- | ---------- |
| a@example.com | hosted | invoice  | 2027-02-01 | 2027-03-01 |

_Listed, not failed: the 14-day window catches a monthly job's first occurrence only if it is due within 14 days of the approval. Pending accounts are excluded from the share above — the share is computed over decided accounts only._

## Accounts

| Account       | Created    | Route   | Working  | Without help | Status                                            |
| ------------- | ---------- | ------- | -------- | ------------ | ------------------------------------------------- |
| a@example.com | 2027-01-20 | hosted  | yes      | yes          | counts                                            |
| b@example.com | <date>     | <route> | <yes/no> | <yes/no>     | <counts / helped / pending / no working workflow> |

_Every account created in the period appears, so the share is auditable by name in the meeting (small numbers), as in phase 2. "helped" = a setup-bucket support entry for the account dated before the workflow's success; it does not count toward the route's share._

## Free-plan check — ever on a paid subscription

Evaluated three months after the launch date (decision 015).

| Metric                                                  | Share   | Raw             | Threshold | Verdict   |
| ------------------------------------------------------- | ------- | --------------- | --------- | --------- |
| Active post-launch accounts ever on a paid subscription | <share> | <paid>/<active> | ≥ 2%      | <verdict> |

_Active = a heartbeat in the last 30 days; post-launch = the account was created after the launch date; pilot accounts are excluded (decision 015: their deposits and payments are a different population). Raw counts sit beside the share (small numbers). The numerator counts any billing activation (`billing_events`). "undecided (within one account)" — the same rule as the phase 2 gate, here within one account of the 2% threshold on either side. Below 2% at the evaluation is what puts a workflow limit on the free plan, existing workflows kept (decision 011); the limit and its number are decided and recorded in the decision log when that happens — not here._

## Free accounts by AI route of their latest drafted version

| Route                 | Free accounts | Share   |
| --------------------- | ------------- | ------- |
| paste                 | <n>           | <share> |
| own-key               | <n>           | <share> |
| hosted                | <n>           | <share> |
| connector             | <n>           | <share> |
| no AI-drafted version | <n>           | <share> |

_The route is the provenance route of the account's latest AI-drafted version across all its workflows (a later repair, import or restore does not change it). An account with no AI-drafted version (recorded, imported, the sample) has no route and lands in the last row._

## Support minutes — free versus paid accounts

| Plan at the entry | Minutes | Entries |
| ----------------- | ------- | ------- |
| free              | <n>     | <n>     |
| paid              | <n>     | <n>     |

_The plan at the time of each support entry, derived from subscription history — not the plan at report time._

## Cost line

| Line                                          | Value        |
| --------------------------------------------- | ------------ |
| Route A (hosted) AI cost per working workflow | not measured |
| Route A (hosted) AI cost per repair           | not measured |

_From `ai_usage` once that table exists (`add-hosted-ai-drafting`); until then the template shows "not measured". Feeds the pricing numbers (Final Plan 2.13)._

## Tokens per built workflow

| Line                   | Value        |
| ---------------------- | ------------ |
| Built workflows        | no data      |
| Input tokens — median  | no data      |
| Input tokens — p90     | no data      |
| Output tokens — median | no data      |
| Output tokens — p90    | no data      |

_From settled `ai_usage` rows of purpose `build-step` (`add-guided-builder` task 6.1): per built workflow, the summed input and output tokens, then the median and nearest-rank p90 across built workflows, with raw totals beside. Repairs, edits and draft-only routes stay on the cost line so the routes stay comparable. `not measured` without the ledger table; `no data` when no workflow has build-step rows yet. These are the numbers the owner uses to judge whether step-by-step building costs too much (decision-log 024 §6)._

## Blind spot

Unpaired devices send nothing (usage counters stay on the device), so free users who never pair are not counted. This is the report's stated blind spot.

_Routes paste and own-key above therefore report a floor, and every free-plan number counts only paired users — accepted and printed rather than hidden._

How to produce this: `pnpm --filter @bwa/backend exec tsx scripts/launch-report.ts --since <YYYY-MM-DD>` on the server (`--format csv` for the ledger; `--end` anchors every window, default now; `--launch` overrides the launch date, default 2027-01-12 — decision 015's target, which moves with the actual public launch).
Every column's definition: `openspec/specs/pilot-metrics/spec.md` — fixed before the numbers exist; definitions are fixture-tested code, never a spreadsheet edit.
