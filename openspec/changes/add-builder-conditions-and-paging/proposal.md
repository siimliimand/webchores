# Proposal

## Why

A real session on 2026-12-16 (go through filtered job ads, keep those whose "Töö tüüp" contains "osaline", save their addresses to a CSV, repeat on all 41 result pages) could not be finished. The builder has no way to express a condition, a page address as a row, or further result pages. Worse, it hid this: the AI said a file was saved when none was, and said a value contained a word it had never read.

## What Changes

**What a workflow can do**
- **Only when.** Inside a repeat, the remaining steps for an item run only when a value on the page contains, or does not contain, a given text. The extension compares, never the AI.
- **Read a value by its caption.** "Töö tüüp → täistööaeg või osaline tööaeg" becomes something the AI can point at and a run can find again, wherever it stands on the page.
- **Save a row.** A step that adds one row to a CSV, with values that were read and the page's address. A known address is not added twice.
- **All result pages.** A repeat can go on to the next result page until there is none, also where the pager has only numbers.

**Long jobs go on where they stopped**
- **Continue by itself.** After a switched-off computer, a Chrome restart or a closed tab, the run goes on with the first item that is not done. Today it starts again from the beginning, at most twice.
- **Wait out short problems.** No internet or a page that does not load: the run waits and tries that item again.
- **One bad item does not end the job.** It is tried again at the end and otherwise listed as left out. Many bad items in a row still stop the job.
- **Nothing found is lost.** A failed or stopped job keeps its progress and rows. The user can continue, start over, or save the rows found so far; the next scheduled run continues by itself.
- **Items are recognised by their link,** so ads that were added or removed in the meantime lead to neither doubles nor gaps.

**Where rows are saved**
- **The user picks the file.** A step that saves rows asks for it with Chrome's own file dialog: create a new file or choose an existing one, in any folder. New rows go at the end of the file and what is already there stays. Downloads remains possible.

**How the builder talks**
- **A list instead of a text box.** A question with a few possible answers, yes/no first of all, is shown as a select.
- **No false success.** A download step counts only when a file really started downloading. When the AI says an instruction is finished but no step was added, the panel says so.
- **Remove the last step.** A wrong confirmed step no longer means starting over.
- **Every value that is read gets a name.** Today's instructions to the AI contradict themselves here, so values were read and then lost.
- **No more screenshot requests.** The picture never reached the AI, so the question only cost the user a click and a turn.
- **Ids made anew on each load** are not used to find an element again. This is what blocked the session. The part for CSS paths is already fixed in the working tree.

Out of scope:
- a repeat inside a repeat, and conditions outside a repeat
- several conditions combined with "and" / "or"
- result lists that load more on scroll, or change page without changing the address
- skipping ads that an earlier **finished** run already opened
- continuing in the middle of an item, or in a long workflow without a repeat; those start again from the item's or the workflow's first step
- continuing on another computer
- choosing a folder for files a site offers for download; those still go to Downloads
- XLSX files

## Capabilities

### New Capabilities

- `run-continuation`: saving the progress of a long repeat, continuing it after an interruption or failure, waiting out short problems and leaving out single bad items.

### Modified Capabilities

- `teaching-loop`: conditions, rows and result pages in a guided session; choosing the file; answer lists; removing the last step; no false success.
- `workflow-schema`: a caption locator, optional reads, text conditions that ignore case, the page address in a row, result pages on a repeat.
- `workflow-interpreter`: how a run follows result pages, treats a missing optional value, and keeps one item's values from the next; restarts use saved progress.
- `workflow-memory`: rows can go to a file the user chose; what happens when that file cannot be written; rows of an unfinished job.
- `file-capture`: the extension may read one kind of file from disk, the one the user chose for rows.
- `privacy-compliance`: the page outline names captions whose values can be read, without the values.
- `recorder`: generated ids are not used in locators.
- `repair-and-autonomy`: a repaired run continues instead of starting over.

## Impact

- `packages/workflow-schema` (schema, validation, rendering, diff, JSON Schema) and `packages/interpreter` (locators, loop, branch, extract, collect). Both stay free of `chrome.*`.
- `packages/drafting`: the guided answer contract, parser and prompts.
- `apps/extension`: builder session, repeat and log modules, outline, page adapter, offscreen document (file writing), memory at the end of a run, run recovery, queue and scheduler, side panel.
- `apps/backend`: no new code, but it validates workflows with the shared schema, so **the server must be deployed before the extension**. An older extension refuses a workflow that uses the new fields.
- No new manifest permission. Whether Chrome keeps access to a chosen file between sessions for an extension is not known; task 1.1 finds out before anything is built on it, and the design works either way.
- `e2e`: a new end-to-end test with a filtered, two-page list that gets new ids on each load.
- Docs: a decision-log entry amending 036 and 037 and recording how jobs continue.
- Milestones: phase 3 "AI teaching" for the builder, and the phase 1 runner for continuing jobs (Implementation Plan, phases 3 to 6 outline).
- Builds on `add-guided-builder`, `add-user-led-builder-steps`, `add-workflow-memory` and `add-core-runner`, whose requirements it modifies, so it must be archived after all four. Runs in parallel with `add-billing`, `add-store-thin-build` and `move-to-webchores-domain`.
