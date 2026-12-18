# Design

## Context

See proposal.md for the motivation. What the code does today:

- `addRow` refuses without an open repeat. `OpenBlockActions` holds the only form for it.
- `rowLogStep` makes a `collect` step from `values`. The page's address becomes its `key`, so a row with an address that was saved before is skipped. That is right for a list of ads and wrong for one page read every day.
- The schema and the interpreter already accept a `collect` step with `values` outside a loop.
- A Google file is kept under `googleFile:<workflow>:<step id>`. While building, steps are renumbered, and the draft gets its ids at the end. That is why decision 045 moved the choice to the workflow's page.
- `addRowsToSheet` puts a value under the header with exactly its column name. `readHeader` exists.
- `createFor` makes an empty Sheet; its header comes with the first rows.
- The file page shows only Google Sheets and Docs, so an Excel file is simply not in its list.
- Without a saving step, values read in a repeat are written to one CSV file per run.

## Goals / Non-Goals

**Goals:**
- Everything about saving is decided on one card, while the page with the values is open.

**Non-Goals:**
- A wider Google scope. `drive.file` stays.
- Writing to the header of a Sheet the user already had.

## Baseline Coverage

| Capability | Implemented here | Deferred |
| --- | --- | --- |
| `workflow-schema` | None of the baseline; the date of the run is added | All others unchanged |
| `privacy-compliance` | None of the baseline; column names are added | All others unchanged |
| `teaching-loop`, `google-files` | None of the baseline; requirements of earlier changes are modified | All others unchanged |

## Decisions

### 1. The choice waits in a slot of the session

A workflow has at most one saving step, so one slot is enough: `googleFile:<workflow>:draft`. The card, the file page's answer and the column matching all write there, whatever the step's number is. When the draft is stored, the slot is copied to the id of its `collect` step and removed. Stopping the session removes it too.

A new Sheet is only a name in the slot until the step is confirmed.

*Alternative:* ids that never change for log steps. Rejected: it touches every place that renumbers, for one user.

### 2. One card, three parts

The card opens from "Save data" and is a state of its own in the session (`session.saving`, shown over the waiting status `pick` or `next-step`, so no other screen had to learn a new status), so it survives a closed panel and a restarted worker while the user is on the file page.

1. **Where:** New Google Sheet, existing Google Sheet, Google Doc, CSV file. The permission prompt for Google must come from the click itself, as in `withAccess` today; that code is shared with the workflow's page.
2. **What:** the values that can be saved, each with a tick; the page's address; the date. For an existing Sheet, each value has a list of columns beside it.
3. **Example row:** drawn from the values read on the shown page. They are already on the device and go into no AI turn.

The answer of the file page reaches the background, which stores it in the slot and tells the panel. The card then reads the header. If the file has several sheets, the card asks for one first.

"Cancel this step" of `add-ai-judged-steps` closes the card too.

### 3. Matching belongs to the choice, not to the document

`GoogleChoice` gets `columns?: Record<string, string>`, from the step's column name to the Sheet's. The document keeps its own names. So the Sheet's names never leave the device, and another Sheet can be chosen later without a new version of the workflow.

`addRowsToSheet` gets the map and translates names when it looks up the header. Names that are not in the map are used as they are, so existing choices keep working. Waiting rows hold the step's names and are translated when they are sent; a later match therefore also helps rows that already wait.

A Sheet whose first row is empty needs no matching: it gets the step's names.

Suggestions compare names in lower case without accents, spaces, `_` and `-`. The AI is not asked, because it must not see the Sheet's names.

### 4. Rows outside a repeat have no key

`rowLogStep` sets `key` only for a step inside a repeat. Outside, every successful run adds its row. Sending the same batch twice is already prevented by the batch id, not by the key.

### 5. `run_date`

A reserved value like `page_url`, filled from the start time kept in the run state, so a run that pauses or crosses midnight keeps one date. The interpreter stays pure: the host gives it the date text when the run starts. Year-month-day sorts well and is read as a date by people in every country. It is written as text, like all page values.

The date is ticked by default outside a repeat and not inside one.

### 6. Changing the step

Opening the card again fills it from the step and the slot. When a value that was read after the saving step is ticked, the step moves to right after that read, within its repeat or path. Values read on only one path stay possible and are empty on the other, as today.

This replaces the in-place change of the file name in `add-ai-judged-steps`.

### 7. What stays on the workflow's page

`GoogleDestinations` keeps "Choose another" and gets the same matching part, because a Sheet can change after approval. Both use one component.

## Risks / Trade-offs

- [A file picked on our page may not be usable by the extension] → Tested first with a real account (task 1.1). If it fails, the release offers only a new Sheet or Doc, and existing files wait for another way to pass the access.
- [A new Sheet stays behind when the step is removed] → The panel says so. Deleting a user's file would be worse.
- [The header of a new Sheet no longer fits after columns were added] → The card shows the missing column, as for any Sheet. The user adds it or chooses another new Sheet.
- [An older extension gets a document with `run_date`] → Its validation refuses the unknown placeholder, so it does not run wrongly.

## Migration Plan

1. Deploy the backend with the new schema, then release the extension.
2. Sessions with a saving step and no slot open the card with the file missing, and say so. The step itself stays.
3. Approved workflows do not change. Their key stays as it was approved.
4. Rollback of the extension: choices without `columns` work as before; workflows that use `run_date` must wait for the new version.
