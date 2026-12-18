# Proposal

## Why

On 2026-12-18 the owner looked at the cvkeskus.ee job-ads workflow "cvk", built on 2026-12-17. It did the first result page only, and its Google Sheet stayed empty. There were three causes:

- **A bug:** after clicking the pager the run reads the page's address before the browser has left page 1. It sees the same address and ends the repeat: "the next page leads to the same address; stopped after 1 result page".
- **Rows wait for the end:** rows go to Google only after a run has succeeded. Test runs never write, and the real run failed at item 18, so nothing reached the Sheet.
- **A missing feature:** a list inside an item page cannot be repeated, because a run holds one repeat at a time (decision 037).

The owner also wants pauses between items and between result pages, and the Sheet filled while the run goes on.

## What Changes

**Result pages open reliably (bug fix)**
- After the click on the next page, the run waits until the page has really changed before it compares addresses.
- After result pages are set, a click on the same pager is not kept as a separate step.

**Pauses between items and between result pages**
- Every repeat pauses for a random time between items and between result pages, also when nothing is set.
- The user can set their own pause: an amount and a unit (seconds, minutes, hours, days, weeks, months). The amount can be fixed, or a range from which a random length is chosen each time.
- A long pause survives Chrome restarts. The panel shows when the job goes on and offers "Go on now".

**A repeat inside a repeat**
- On an item's page the user can point at another list and repeat steps for each of its items, up to three levels deep.
- Each level has its own result pages, pauses, way back and failure counts. A stopped job continues at the same item on every level.

**The Sheet is filled while the run goes on (amends decision 045)**
- When a Sheet is chosen, the builder checks it. An empty Sheet gets the header. When the Sheet already has other columns, the panel shows the difference and asks: match the columns, add the missing ones, or choose another file.
- During a run each value goes to its cell soon after it is read, in the row of the current item. A row can start with some cells and get the rest from later steps.
- The run finds the item's row again: the row it added, or a row whose key column already holds the item's key. A filled cell is never changed, unless the user allowed it for that column.
- Rows already written stay when a run fails or is stopped. Test runs, trials and building still write nothing.
- A Google Doc gets its line when the item is finished. A chosen CSV file gets its row when the item is finished. A CSV file in Downloads is still written when the run ends, now also when it fails.
- **BREAKING (for disclosures):** the read-only exception grows from "adds rows at the end after a successful run" to "adds rows and fills empty cells of the chosen Sheet while the run goes on". The privacy policy, terms, store texts, Google consent text and claims audit change with it.

Implementation plan: phase 3 (teaching loop) and the run continuation of phase 2. This change builds on `add-builder-conditions-and-paging`, `add-condition-paths-tabs-and-google-files`, `add-ai-judged-steps` and `simplify-saving-data`, and must be archived after them. It does not run in parallel with them, because it changes the same repeat, row and Google code.

Not included: result pages that keep the same address (the way back opens the page by its address); a repeat inside a condition's path inside another repeat; reading `.xlsx` files; changing a Sheet's existing header names; pauses between steps that are not part of a repeat.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workflow-schema`: a repeat inside a repeat, pauses on a repeat, cells that may be overwritten.
- `workflow-interpreter`: waiting for the next result page, pauses, nested repeats, values handed over as they are read.
- `run-continuation`: long pauses and nested progress across restarts; the week limit does not count planned pauses.
- `teaching-loop`: pointing at a list inside an item, setting pauses, checking the chosen Sheet, the pager not kept as a step.
- `google-files`: cells are written while the run goes on, the item's row is found again, filled cells are kept.
- `workflow-memory`: rows that were sent stay in the collection when a run does not succeed.
- `privacy-compliance`: the wider exception to read-only and its disclosure.
- `run-scheduling`: a scheduled occurrence that comes due while the same job is pausing.

## Impact

- `packages/workflow-schema`: `loop.pause`, nested `loop` validation, `collect.overwrite`, plain-language view, approval texts.
- `packages/interpreter`: a stack of repeat frames instead of one, pauses through the existing `retryAt` timing, a wait for the next page, cells handed to the host while the run goes on. It stays pure: random numbers and the clock come in through dependencies.
- Extension: `adapter/chromeAdapter.ts` and `content/inpage.ts` (next page), `host/runner.ts`, `host/memoryRun.ts`, `google/sheet.ts`, `google/waiting.ts`, `google/sender.ts`, `builder/session.ts`, `builder/repeat.ts`, `builder/log.ts`, the side panel's builder and workflow pages.
- `packages/drafting`: the AI guide learns nested repeats and pauses.
- The backend validates documents with the shared schema, so it must be deployed before the extension is released. No database change.
- Docs: decision log (amends 037 and 045, and 040.6 for the week limit), privacy policy, terms, store listing, claims audit, Google setup guide, the invariant in `openspec/config.yaml`.
