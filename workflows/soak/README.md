# Soak workflows (task 10.1)

The three real Fetch workflows for the two-week soak (tasks 10.2–10.5).
**The JSON files here are structurally valid skeletons** — they pass
`validateWorkflow` but use placeholder hosts/locators. They are NOT done
until every item in the per-file checklist below is replaced with a real
target site and verified by an import + approval + scheduled run on the
device.

## The three workflows

| File | Cadence | Cron (Europe/Tallinn) | Late window | Soak evidence |
|---|---|---|---|---|
| `soak-monthly-statement.json` | Monthly | `0 9 15 * *` (9:00 on the 15th) | default: 7-day cap (gap to next occurrence) | Month input defaults to `previous_month`, so a December run fetches November and a January run fetches December — the two-months requirement completes in January. **Placeholder site** (`billing.example.invalid`) pending the real portal; its download step is already scoped with `within` (row containing the month label) per `harden-run-correctness` 2.3 — under the ambiguity rule an unscoped "Download" locator on a statements table fails by design. |
| `x-history-weekly.json` | Weekly | `0 9 * * 1` (Mondays 9:00) | `lateRunDays: 2` | **REAL SITE** (x.com History page, locators verified on the live page through v4). This replaces the placeholder `soak-weekly-report.json` as the weekly soak job (decision-log 008). |
| `soak-daily-digest.json` | Daily | `0 8 * * *` (daily 8:00) | default: 1 day (gap to next occurrence) | High-frequency occurrence + idempotency observation. **Placeholder site** (`dashboard.example.invalid`) pending the real portal. |

`soak-weekly-report.json` stays in the folder only until `x-history-weekly.json` is imported on the device; delete it at import time so exactly three jobs are scheduled.

Re-validated against `add-offline-aware-scheduling` (task 4.2): no trigger declares a
late-run window any more, so the soak exercises the new default window and the derived
catch-up policy — `latest` for the digest and the weekly report (they fetch what the
portal currently shows), `each` for the monthly statement (its `month` input defaults to
`previous_month`, so every missed month is fetched). No explicit `catchUp` value is set:
the derivation is right for each job's purpose, and the soak then exercises the
derivation and its plain-words approval screen too.

## The Watch workflow (add-watch-workflows task 5.3)

| File | Cadence | Cron (Europe/Tallinn) | Late window | Watches |
|---|---|---|---|---|
| `x-history-watch.json` | Weekly | `30 9 * * 1` (Mondays 9:30, staggered 30 min after the weekly fetch) | `lateRunDays: 2` (same window as the weekly fetch) | **REAL SITE** — the x.com History page's posts list (`css=[data-testid=tweet]` rows, the same elements the weekly fetch verified through v4). Reports how many posts are new since the last check. |

Authoring choices, so the drill evidence is readable:

- **List source, whole-text keys** — the rows are tweet cells, not named
  fields, so the compare declares no `key`: items are identified by their
  whole normalised text. The extract carries the required container scope
  (`within: role=main, containsText "History"`), which is what makes it a
  list a compare can watch.
- **`report` defaults to `new`** — deletions on X are noisy (retracts,
  edits), so the notice counts new posts only.
- **`allowEmpty` omitted (false)** — an active account's history page is
  never legitimately empty; an empty list should pause as a broken page,
  not sail through as "no changes".
- **Count-only notice** — the `email_notice` output carries no
  `includeChanges`, so the email gives "N new posts" and the post texts
  never leave the device.

Before the drill (the human/team steps — authoring + validation happened in
the repo, running does not): verify the extract locators in DevTools on the
live page (the per-file checklist above applies to this file too — in
particular confirm the `main` landmark whose text contains "History" wraps
the timeline), import, approve, sign in, and let the first occurrence pass
as the **baseline** (it reports nothing and saves the seen items). A second
occurrence after posting reports the new posts once.

## Sign-in model

No credentials live in these files (never put passwords in workflow JSON).
Each workflow's first expect-bearing step carries `onFail:
request_sign_in`: when the session is dead, the portal shows its sign-in
page instead of the expected landing text, the step fails, and the run
enters the sign-in-requested state. The user signs in on the device; the
run resumes. Session survival across runs is exactly the
session-lifetime data the soak collects (task 10.5's table).

## Per-file replacement checklist (definition of done)

For each file:

- [ ] `permissions.domains` — the real portal host(s).
- [ ] Step `navigate` URLs — real portal URLs.
- [ ] `expect.textVisible` on the landing step — a string only visible on
      the signed-in landing page (this is what detects a dead session).
- [ ] Locators — real, checked in DevTools on the target site (ranked
      order: semantic first, CSS/text fallbacks after). Under
      `harden-run-correctness` uniqueness semantics a locator matching more
      than one visible element FAILS the step (no fall-through), so any
      "Download"-per-row target needs a `within` row scope like the monthly
      workflow's; verify uniqueness in DevTools, not just presence.
- [ ] `within` scopes + the `monthLabel` transform's `pattern` — the row
      label format must match what the real portal prints.
- [ ] The download step — real download link locator, correct `saveAs`
      folder, real `mime` + sensible `minBytes`.
- [ ] Cron/timezone — adjusted to when the portal actually publishes the
      document (a monthly statement fetched on the 15th assumes mid-month
      publishing).
- [ ] `version` bumped + a `changeNote` (plain text, ≤500 chars) describing
      what changed and why — the version-bump rule (docs/soak-findings.md finding 5) and
      add-version-history-and-diff task 3.1: the approval screen shows the
      note as "the author's words" next to the computed diff, so the user
      approving the fix can tell what we changed without re-reading the
      whole workflow.
- [ ] Validated: `pnpm --filter @bwa/workflow-schema test` still green and
      the file passes `validateWorkflow` (script below).

## Validate locally

```sh
node --import tsx -e "
import { validateWorkflow } from '@bwa/workflow-schema'
import { readFileSync } from 'node:fs'
for (const f of ['soak-monthly-statement.json','soak-weekly-report.json','soak-daily-digest.json','x-history-weekly.json','x-history-watch.json']) {
  const r = validateWorkflow(JSON.parse(readFileSync('workflows/soak/'+f,'utf8')))
  console.log(f, r.ok ? 'VALID' : JSON.stringify(r.issues ?? r.errors, null, 2))
}"
```

## What comes after (tasks 10.2–10.3)

Import all three on the device, approve, schedule. Verify idempotency
keys prevent duplicate fetches when a due time fires twice. Then the
two-week soak with the no-silent-failure audit: every scheduled
occurrence has a backend-confirmed terminal state, or a waiting state
while its late-run window is open.
