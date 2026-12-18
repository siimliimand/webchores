# Design

## Context

What was found on 2026-12-18, from the production database and the code:

- **Result pages.** `openNextPage` (`apps/extension/src/adapter/chromeAdapter.ts`) sends the `next-page` click to the content script. The script (`content/inpage.ts`) starts `clickUntilAlive` without waiting for it and answers `ok` at once. The machine (`nextResultPage`, `packages/interpreter/src/machine.ts`) then calls `currentUrl()`, and page 1's content script still answers with page 1's address. So `there === here`, and the repeat ends with "the next page leads to the same address". The trial of "cvk" shows exactly this. The page-2 click that the session kept as step `s7` after the loop is a separate problem: it is a plain click on the pager, not the result-pages entry that `builder/repeat.ts` filters out.
- **One repeat at a time.** `RunState.loop` is a single `LoopFrame`, and `ItemProgress` belongs to one `loopStepId`. `validate.ts` refuses a repeat in a path inside another repeat ("a run holds one repeat at a time"). Decision 037 lists "no repeat inside a repeat" as a limit.
- **Timed waits are recorded, not waited for.** A transient item failure sets `progress.retryAt`, but nothing in the host reads it (found on 2026-12-18 while implementing): the machine goes on at once. This change adds the host's wait for `retryAt` and for the new pauses. Progress is saved after each item and survives restarts (run-continuation).
- **Google rows.** `prepareMemoryEnd` (`host/memoryRun.ts`) builds Google batches only for a `succeeded`, non-diagnostic run. `google/sheet.ts` appends whole batches with `appendCells` and records one spreadsheet-level developer-metadata marker per step, so a lost answer is not repeated. The OAuth scope is `drive.file`.
- **The data.** About half of the cvkeskus ads in the owner's search are in English ("Job type", "Full-time"). The owner decided that the workflow, not the extension, handles mixed languages, so nothing here translates.

## Goals / Non-Goals

**Goals:**
- Result pages open reliably on sites whose pager loads a new address.
- Pauses between items and between pages, random by default, from seconds to months, surviving restarts.
- Repeats up to three levels deep, with continuation on every level.
- A Sheet that fills while the run goes on, with each item's values in one row, and filled cells kept unless the user allowed overwriting.

**Non-Goals:**
- Pagers that keep the same address. The way back opens the result page by its address, so it would open page 1 again.
- A repeat inside a condition's path inside another repeat.
- Translating captions, or matching captions in several languages.
- Pauses between steps outside a repeat.
- Cell-level writing for CSV files and Docs. They get a row or line per finished item.

## Baseline Coverage

| Capability | Implemented here | Deferred |
| --- | --- | --- |
| `workflow-schema` | None of the baseline; nested repeats, pauses and `overwrite` are added | All others unchanged |
| `workflow-interpreter` | None of the baseline; waiting for the next page, pauses, nested frames and live values are added | All others unchanged |
| `run-scheduling` | None of the baseline; an occurrence during a pausing run is added | All others unchanged |
| `privacy-compliance` | None of the baseline; requirements of `add-condition-paths-tabs-and-google-files` are modified | All others unchanged |
| `teaching-loop`, `google-files`, `run-continuation`, `workflow-memory` | None of the baseline; requirements of earlier, unarchived changes are modified | All others unchanged |

## Decisions

### 1. The next page counts once the address changed

The content script answers the `click` only after the click was dispatched. Then `openNextPage` waits, within the step's time limit, until `currentUrl()` returns an address different from the one before the click. The `page-ready` probe already retries while the old frame is torn down. When the address never changes, the machine gets the old address and ends the repeat with "the next page did not open". The visited-address rule stays as it is.

*Alternative:* wait for the list to change. Rejected, because the way back works by address anyway, so a pager that keeps the address cannot work (Non-Goals).

### 2. Pauses are data on the loop, timed through `retryAt`

```ts
type Pause = { unit: 'seconds' | 'minutes' | 'hours' | 'days' | 'weeks' | 'months'; min: number; max?: number }
loop.pause?: { items?: Pause; pages?: Pause }
```

A missing `items` means 2–6 s, and a missing `pages` means 5–15 s. These defaults live in the interpreter, not in the document, so older documents pause too. A month is 30 days, and the cap is 365 days. The machine draws a length through a new `random()` dependency, so the interpreter stays pure and tests stay deterministic. It then records `state.pause` (`{ key, until, seconds }`) and jumps back to the repeat step with every frame unchanged. The record's `key` names the pause point (`item:<page>:<index>` or `page:<page>`), so the next step event after the wait counts as the pause served and does not pause again; "Go on now" is that same event sent early. The host waits for `state.pause.until` and for `progress.retryAt`:

- waits in memory when the pause is at most 30 s;
- otherwise saves progress and sets a `chrome.alarms` alarm, which works for pauses of any length and across restarts;
- does not hold the keep-awake lock while paused.

Test runs, trials and session tries cap every pause at 5 s, using the existing `eachLimit` marker, and log the real length.

The 7-day limit for unfinished jobs is measured from the later of the last finished item and the end of the last planned pause.

*Alternative:* a `wait` step. Rejected: it would be a step the user has to place, and the owner asked for a property of the repeat.

### 3. Nested repeats: a stack of frames

`RunState.loop` stays the **innermost** frame, and a new `outerLoops` holds the frames around it, outermost first. A saved state without `outerLoops` is a stack of one, so old states and every single-repeat run look as they always did. Body handling, the way back, failure handling (`handleItemFailure`) and `nextResultPage` act on `loop`. When an inner repeat starts, the machine pushes the outer frame; when it ends, it pops it and goes on with the outer body after the inner repeat's last step, as if that step had passed.

Progress follows the same idea: `progress` stays the **outermost** repeat's (what the panel and a taken-over job read), and `innerProgress` holds the progress of repeats inside another one, each with `parentId`, the identity of the outer item it belongs to. An inner progress whose `parentId` is not the outer item being done is not reused. An inner repeat's progress is dropped when it ends, because its items belong to the outer item then. An inner item's identity is the hash of the outer item's identity plus its own link or text. That way the same file under two ads counts twice, and continuation finds its place on every level.

Validation:

- an inner `loop` and all its body ids are a contiguous part of the outer `steps`;
- depth is at most 3;
- the inner way back uses `{{inner_page_url}}`;
- the existing "repeat in a path inside a repeat" refusal stays.

Variables: inner-body variables are cleared per inner item, and outer variables stay. The run-wide limit is 10,000 opened items, all levels together. The per-level `maxIterations` and page limits stay as they are.

*Alternative:* recursion through a sub-run. Rejected: run state must be one serialisable record for continuation.

### 4. The builder: one more level, the same gestures

The session keeps a stack of open repeats. "For each" is offered when the user points at a list while an item page of an open repeat is shown and fewer than three repeats are open. "Done with this item" ends the innermost repeat. Result pages are offered right after any repeat ends, as today. `builder/repeat.ts` shapes the log into nested loops. After result pages are set, a click whose element is inside that pager's container is refused, with no step and a panel line. Pauses are edited on the repeat's card, and changing them is a confirmed-step change (decision 046), so it makes a new version.

### 5. Live values: the machine hands cells over, the host writes them

The interpreter stays pure. When a step sets a variable that a Google-bound `collect` step names in `values` within the same repeat level, the machine appends `{ stepId, itemKey, column, value }` to `state.cellsPending`. Values read before the collect step, and after it, are both handed over. The `collect` step itself marks the row's existence and its key. Outside a repeat the item key is the run id.

The host moves `cellsPending` into the device's waiting queue in the same storage write as the step's progress, so nothing is lost or sent twice. The existing sender (`google/sender.ts`) drains the queue in order. It groups cells per row and sends at most one `batchUpdate` per 2 s, which stays well under Sheets' 60 writes per minute per user, and it backs off on 429.

Per item row:

1. **Find the row.** Search developer metadata with key `webchores:<workflow>:<step>:<itemKeyHash>` and row location. Metadata on a row dimension moves with sorting and inserts. If it is not found and the step has a key column, read that column once per run and cache it, then look up the key. Otherwise append a new row after the last filled row and create the row metadata in the same `batchUpdate`.
2. **Read that row's cells** (one `values.get`).
3. **Write only cells that are empty**, or whose column is in `collect.overwrite`. Count the skipped ones for the log.

The `batchUpdate` is atomic. If its answer is lost, step 1 finds the row on the next attempt, and step 3 is idempotent because cells already written are no longer empty or hold the same value.

Docs and chosen CSV files keep their row path, but it is triggered when an item finishes instead of at run end. Downloads CSV is written at run end for every terminal state, so one file save happens per run. Rows join the device collection when they are written, and input values still move only on success.

Diagnostic runs (`isDiagnosticState`) never fill the queue. They show the rows they would have written, as trials do today.

### 6. The Sheet check at confirm time stays on the device

On choosing an existing Sheet, the panel reads row 1 (already done for matching in `simplify-saving-data`) and classifies the Sheet: empty, the same columns, or different. Different means:

- missing step columns: match, add at the end of row 1, or choose another file;
- extra Sheet columns: left empty.

Adding header cells is written on confirm. It is the only header write, and it never renames or moves existing headers. The AI sees the step's column names and the user's words; it can set `overwrite` when the user's instruction names columns, and the card shows it.

The owner decided on 2026-12-18 that header names may go to the AI. This happens only when the user presses "Let the AI suggest the matching": one request carries the header names of row 1 (at most 50 names, 80 characters each) and the step's column names, never the file's id or title, never data rows or the key column. The answer is shown as an editable matching and applied only on confirm. The comparison itself, finding rows and reading cells stay on the device. The AI sees the step's column names and the user's words; it can set `overwrite` when the user's instruction names columns, and the card shows it.

### 7. Scheduling while a run pauses

An occurrence that comes due while the same workflow's run is still going on, pausing or not, is recorded `skipped-duplicate` with a reason that names the earlier run. Overlap is not new: a long run could already outlast an interval. Pauses make it common, so the schedule setting warns when the longest pause is longer than the schedule's interval.

## Risks / Trade-offs

- **Partial rows in the user's Sheet** after a failed run. This is intended. The card, the approval and the failure message say so.
- **More Google calls.** The calls per item are a metadata search, a row read and one write, against today's one call per 500 rows. Grouping and the 2-second pace keep it inside quota. A very fast list just lags behind, and it never fails the run.
- **Row metadata accumulates** in the Sheet, one entry per row (Google allows 30,000 metadata entries per spreadsheet). A Sheet that reaches it falls back to finding rows by key, and the panel says so. A cleanup is not part of this change.
- **The user edits the row while the run writes it.** A cell the user filled first wins. The read and the write are close together but not atomic, so a user typing into the same cell within a second can lose to the run.
- **Long pauses hide a broken site for weeks.** The run log and the workflow's page show the time of the next item. When the item fails after the pause, the existing failure handling applies.
- **The default pause makes every repeat slower,** about 4 s per item: about 7 minutes for 100 items instead of about 3. The owner asked for random pauses by default. Users can set the pause to 0 seconds.
- **The disclosures change.** The Google verification texts and the claims audit rows G1–G9 must be redone before a release offers live writing. The store thin build has no Google, so it is unaffected.

## Migration Plan

- Old documents validate unchanged and get the default pauses. A saved `loop` state reads as a stack of one, and a saved single-level progress reads as `levels[0]`.
- Rows already waiting from older runs are sent by the existing batch path. New runs use the per-row path.
- Release order: backend first (shared schema and drafting guide), then the extension.

## Open Questions

None. The owner decided on 2026-12-18: header names may go to the AI on the user's request (decision 6), and an occurrence during a pausing run is recorded `skipped-duplicate` (decision 7).
