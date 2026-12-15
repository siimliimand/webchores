# Proposal

## Why

A Fetch workflow forgets everything when its run ends, so it cannot read page 7 today and page 8 tomorrow, and it cannot build up one list of data over several days. The product owner asked for both (2026-12-15). Watch workflows already keep seen items on the device, so the safe way to save memory, only together with a successful run, exists and can be reused.

## What Changes

- **Remembered inputs.** An input may declare that its value is remembered: it starts at its default and, after each successful run, either grows by a fixed number or takes a value the run read from the page.
- **A `collect` step.** It takes rows from a list or table, or one row of named values per run, and adds them to a named collection on the device.
- **One growing CSV file, or a new file per run.** The file is saved in the Downloads folder, in a subfolder if the workflow names one. The growing file is written again in full after each successful run, because Chrome lets the extension replace a downloaded file but not add to it.
- **No duplicates.** A collection may name key columns; a row whose key is already there is not added again.
- **All or nothing.** The remembered value and the new rows are saved in the same write as the run's `succeeded` record. A failed or stopped run, a trial and a replay change neither.
- **An end of the data.** When a list has no rows, the workflow either stops its schedule and tells the user (default), or succeeds and tries the same page again next time.
- **Side panel.** The workflow's page shows the next value and the number of rows, and lets the user change or reset the value, save the file again, and clear the collection.
- **Approval screen.** It says what is remembered, where the file goes, and that manual changes to the growing file are lost.

Out of scope: a folder outside Downloads ("Choose folder", a later change), adding to a file the user edited, XLSX, syncing memory between devices, `collect` and remembered inputs in Watch workflows, and making a `collect` step in the guided builder (its steps cannot point at a whole list yet, decision 031).

## Capabilities

### New Capabilities

- `workflow-memory`: remembered inputs and collected data: when they change, how the file is written, limits, privacy, and what the user can see and change.

### Modified Capabilities

- `workflow-schema`: `collect` joins the fixed step vocabulary; validation rules for remembered inputs and `collect`; the catch-up policy of a workflow with a remembered input.
- `run-scheduling`: a workflow with memory has one unfinished run at a time, and its remembered inputs get their value when the run starts.
- `file-capture`: collected data is saved as a CSV file in Downloads.

## Impact

- `packages/workflow-schema`: `schema.ts`, `validate.ts`, `catchUp.ts`, `interpolate.ts`, `render.ts`, `diff.ts`, `readiness.ts`, the generated JSON Schema and the parity corpus.
- `packages/interpreter`: a `collect` executor and pending rows on the run state. It stays pure.
- `apps/extension`: a memory store, a CSV writer, `host/runner.ts`, `host/scheduler.ts`, `host/reporting.ts`, `lib/stores.ts`, the in-page row reader, the approval screen and the workflow page.
- `packages/drafting`: the drafting guide learns both features. The backend's chat connector validates drafts with the shared package, so it must be deployed with the new schema. No backend table, endpoint or email changes.
- No new extension permission: `downloads` is already optional.
- Milestone: none. The implementation plan does not contain this feature; it is an owner request and extends the phase 1 and 2 runner. Runs in parallel with `add-core-runner`, `add-guided-builder`, `add-billing`, `add-store-thin-build` and `move-to-webchores-domain`. It shares the schema package with `add-guided-builder`.
