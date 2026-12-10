## Why

Watch is one of version 1's two workflow kinds (Final Plan 2.2, 2.8): on a schedule, open a page, read a list or section, and report what is new. The `watch-workflows` baseline is written but nothing implements it: the schema accepts only `kind: "fetch"`, and `compare` is allowed by the structure but rejected by the validator (`STEP_TYPE_REJECTED`). Phase 4 ("Repair, Watch, launch") needs it before the public listing, and it is independent of AI, so it can be built now.

## What Changes

- **Schema:** `kind: "watch"` becomes valid. The `compare` step gains its fields: `source` (the variable an earlier `extract` filled with a list or table), `key` (the fields that identify an item; whole item text when absent), `report` (`new`, or `new_and_removed`) and `allowEmpty`. A Watch workflow has exactly one `compare` step, a Fetch workflow has none, and a Watch workflow needs no idempotency key. Its catch-up policy is always `latest`.
- **Interpreter:** a `compare` executor. It reads the source list, computes item keys, and asks the host's seen-items store which keys are new. The result is a `changes` variable: baseline flag, added items, removed items.
- **Broken page:** if the source list's container is not found, or the list is empty without `allowEmpty`, the run fails with the reason `broken-page` and the schedule pauses until the user resumes it, whatever `onFailure.then` says. A broken page never ends as "no changes".
- **Seen items on the device:** a per-workflow store in extension storage holds the item keys seen so far and the last saved copy. It is written only when the run ends `succeeded`, in the same storage write as the run's terminal record, so a crash after `compare` neither loses nor repeats an alert.
- **Baseline:** the first check, and the first check after an approved version changes `source`, `key` or the list's target, saves the baseline and reports nothing. The approval screen says when a new version will reset the baseline.
- **Notices:** a check that found changes always sends its notice. Checks with no changes follow the default success-notice limit. By default the notice gives only a count ("3 new items on <page>"). Including the changed lines is a per-workflow choice (`includeChanges: true` on the `email_notice` output), and the approval screen says those lines pass through our server. Lines are capped (50 lines, 10 KB), stored on the server only until the email is sent, and never kept in the run history.
- **Side panel:** a Watch workflow's row shows the baseline date, the last check, and the most recent new items (read from device storage, no server).
- **Fixture portal:** a "notices" page whose list grows on demand, for end-to-end tests.

Out of scope: plan gating of Watch emails (`add-billing`), repair of a broken page (needs the repair flow), background page watching (never in version 1), and watching a section's free text rather than a list (follow-up if the pilot asks).

## Capabilities

### New Capabilities

(none)

### Modified Capabilities

- `watch-workflows`: declaring what to compare, seen items committed only on success, a version change that resets the baseline, removed items when asked for, and a broken page pausing the schedule.
- `workflow-schema`: the `watch` kind and the `compare` step become valid, with their validation rules.
- `run-observability`: change notices are not limited, and changed lines leave the device only by choice and only until the email is sent.

## Impact

- `packages/workflow-schema`: `schema.ts` (`kind`, `compareStepSchema`, `includeChanges` on output), `validate.ts` (watch rules; drop the `compare` rejection), `render.ts` and `diff.ts` sentences, regenerated `schema.v1.json`, parity corpus.
- `packages/interpreter`: `compare` executor in `machine.ts`; a `seenItems` port on the adapter interface (the pure core never touches storage); `broken-page` failure reason.
- `apps/extension`: new `host/watchStore.ts` (seen keys and saved copy per workflow, committed with the terminal record); runner and reporting wiring; schedule pause on `broken-page`; approval-screen wording; side-panel Watch row.
- `apps/backend`: ingest accepts `changeCount` and optional `changeLines`; migration adding `run_change_lines` (transient, like `run_attachments`); compose and email-worker deletion after send; account deletion and data export cover the new table.
- `fixtures/`: the growing-list page; Playwright scenarios.
- Milestone: phase 4 "Watch workflows" (Final Plan 2.16; Implementation Plan phases 3 to 6 outline). It is built ahead of the phase 2 gate on decision-log 008's reasoning, and the gate still decides whether it ships. Runs in parallel with `add-ratings-and-autonomy`, `add-readiness-check`, `add-own-ai-drafting` and `add-billing`. It shares `schema.ts` and `validate.ts` with `add-readiness-check` (different objects), and the success-notice decision in `host/reporting.ts` with `add-ratings-and-autonomy` (whichever merges second keeps "change notices always sent"). Each change adds its own migration, renumbered when rebased.
