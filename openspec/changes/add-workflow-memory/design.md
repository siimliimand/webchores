# Design

## Context

See proposal.md for the motivation. What the code does today:

- `resolveInputs` gives each input its override or its default. The scheduler and `runOnDemand` call it when they **queue** a run (`host/scheduler.ts`, `host/runner.ts`), and the result is stored on the queue entry.
- A scoped `extract` puts only text into a variable. `compare` therefore reads the rows again with `readRows`, using the extract's target. A row has its text, and cells by header name only for tables.
- The Watch result travels on the run state as `watchCommit`. `appendRunRecord` saves it in one `setMany` with the history record, only for a `succeeded`, non-diagnostic run.
- `saveCapturedFile` saves bytes to a Downloads-relative path with `conflictAction: 'overwrite'`. The extension never reads files back (`file-capture`), and this change keeps that rule.
- The `output` step's `local_file` kind only records a path. This change leaves it alone.
- The run history keeps the full run state of the last 100 runs. The extension does not ask for `unlimitedStorage`.

## Goals / Non-Goals

**Goals:** each page is read once and each row is kept once across failures, restarts and waiting runs; the file can always be rebuilt from the device's copy.

**Non-Goals:** a general key-value store or expressions in workflows; memory shared by several workflows; server-side copies. Product-level exclusions are in proposal.md.

## Decisions

1. **Memory is declared on the input, not done by steps.** `inputs.page = { type: 'number', default: 1, remember: { add: 1 } }` or `remember: { from: 'lastId' }`. Every `{{page}}` surface works unchanged.
   - Rejected: `remember` and `recall` steps. A draft could put them in the wrong order, and "only after success" would not be visible in the document.

2. **Remembered inputs are resolved at run start.** The queue entry records which inputs the user set by hand. `tryStart` fills every other remembered input from the store. `resolveInputs` gets the stored values as a separate argument, so all callers (on-demand form, early sign-in check, self-test) show and use the same value. A resumed run keeps the `resolvedInputs` on its state.

3. **One unfinished run per workflow with memory.** `nextStartableEntry` skips an entry while the same workflow has an active or waiting run. Without this, a run waiting for sign-in and the next day's run would both read page 7. Diagnostic entries are exempt, because they change nothing. Panel edits are refused during the same time.
   - Rejected: letting both run and comparing the value at commit. The loser's rows would have to be dropped or duplicated.

4. **`collect` step shape.**

   ```json
   { "id": "save", "type": "collect", "source": "products",
     "columns": [
       { "name": "Name", "locators": ["role=heading"] },
       { "name": "Link", "locators": ["role=link"], "read": "link" } ],
     "key": ["Link"], "mode": "append", "onEmpty": "stop",
     "saveAs": "WebChores/products.csv", "separator": "comma" }
   ```

   `mode` defaults to `append`. A column uses `field` (a table header) or `locators`. A table without `columns` keeps all its headers. `values: { "Price": "{{price}}" }` gives one row per run and needs no list. The collection is identified by the step id.
   - Column locators are needed because most product lists are cards, not tables, and one cell with a card's whole text is of little use. `readRows` gains an optional column list and resolves it inside each row. Several matches in one row use the same ambiguity rule as other targets. A cell missing in some rows is empty; missing in all rows means the page changed.

5. **Pending rows live on the run state until the end.** The executor only adds to `collectPending`; several `collect` steps or loop turns add up. `startRun` clears it, as it does `watchCommit`, so a restarted run starts clean. History records and the outbox get counts only: `recordRunOutcome` removes the rows before saving the state.

6. **File first, then commit.** When a run would end `succeeded`, the runner:
   1. merges pending rows with the stored collection (key check, limits),
   2. writes the CSV,
   3. saves the collection, the next input values and the `succeeded` record in one `setMany`.

   If step 1 or 2 fails, the run is recorded as `failed-and-notified` and nothing is committed. This is decided before any terminal record exists, so no terminal state changes. If the worker dies between steps 2 and 3, recovery repeats the sequence; the file is rebuilt from the stored rows plus the pending rows, so nothing is doubled.
   - Rejected: committing first. A file that cannot be saved would then belong to a run that reported success.
   - In `per_run` mode step 1 uses only the pending rows, and the file is saved with `conflictAction: 'uniquify'` under `<name>-<YYYY-MM-DD>.csv`. Repeating the sequence may leave a second identical file; this is accepted.

7. **Storage.** One key for remembered values and one key per collection (`collection:<workflowId>:<stepId>`) in `chrome.storage.local`, so a commit rewrites only the collections of its own workflow. Limits: 10,000 rows and 2 MB per collection, checked before writing. A failed storage write (quota) ends the run as a failure, like a full collection.
   - Rejected: IndexedDB. It cannot share a write with the terminal record.

8. **Versions keep memory.** Values are kept by input name and collections by step id. A changed default does not reset the value; the approval screen says where the workflow continues. If the input's type changes, or a step moves to another id, memory starts again, and the approval screen says so.

9. **End of data.** `readRows` already tells a missing container from an empty one. Missing follows the existing `list-missing` repair path. Empty follows `onEmpty`: `stop` fails with a new code `NO_MORE_ROWS` and sets `pauseSchedule`, which reuses the failure notice without backend changes.

10. **Readiness.** A `collect` step counts as a defined result. Remembered inputs do not call for trials "with other input values"; a workflow with only remembered inputs is treated like one without inputs (decision 033).

## Baseline Coverage

| Capability | Implemented by this change | Deferred |
| --- | --- | --- |
| `workflow-schema` | Fixed vocabulary extended with `collect`; plain-language view, diff and approval cover the new fields | `collect` in recordings and guided steps |
| `run-scheduling` | Catch-up, late-run and on-demand rules applied to remembered inputs | — |
| `file-capture` | Named file in a Downloads subfolder; no reading from disk (honoured, unchanged) | Email attachment of a collected file; folders outside Downloads |
| `privacy-compliance` | Data leaves the device only by choice (honoured: memory never leaves) | — |
| `workflow-interpreter` | Resumable runs and changed-page classification (reused) | — |
| `device-sync` | — | Backup or sync of memory |

## Risks / Trade-offs

- [Rows move between pages while the site changes, so a page-by-page reader misses or repeats some] → a key removes repeats; the drafting guide recommends reading from the oldest end where a site allows it. Missed rows cannot be detected.
- [A site shows the last page again for any higher number, so the value grows for ever] → with a key, the panel shows runs that added no rows; not stopped automatically in this change.
- [The user edits the growing file and loses the changes] → said on the approval screen and beside the file name in the panel.
- [Chrome asks where to save each file] → a scheduled run would then wait and fail at the save time limit. The failure message names this Chrome setting.
- [The file is open in a program that locks it] → the save fails, the run fails, and the next run reads the same page.
- [`chrome.storage.local` is limited for all workflows together] → limits per collection, and a failed write is a reported failure. See the open question.
- [Collected rows may hold personal data] → on the device only, deleted with the workflow, no values in logs.

## Migration Plan

The new fields are optional, so existing documents stay valid and there is no data to migrate. An older extension refuses a document that uses them. Deploy the backend and the drafting guide after the extension version is out, so that the chat connector does not draft workflows that installed extensions refuse. To roll back, stop drafting the new fields; stored memory is ignored by an older extension.

## Open Questions

- Should the extension ask for `unlimitedStorage` to allow larger collections? Not needed for the limits above; decide from pilot use.
