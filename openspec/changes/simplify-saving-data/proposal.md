# Proposal

## Why

On 2026-12-17 the owner could not find out how to store data in a Google file while building a workflow. The choice is hidden in an open repeat, asks for a name instead of a file, and the file itself is chosen on another page after the workflow is finished. The earlier spec asked for the choice on the step's card; decision 045 (detail d) moved it away for technical reasons.

## What Changes

**One visible "Save data" button**
- It appears as soon as a value was read, inside or outside a repeat, and replaces "Save a row for each item". The panel points to it when values were read and not saved.
- Outside a repeat it saves one row for each run, for example today's price. Today that is not possible in the builder.

**Where, and which file, on the same card**
- New Google Sheet, existing Google Sheet, Google Doc, or a CSV file in Downloads.
- Connecting Google, and choosing or creating the file, happen there and then. A new Sheet gets its header at once and can be opened from the card.

**Columns that can be seen**
- For an existing Sheet the card shows its real column names, suggests which value goes where, and lets the user change it. Names no longer have to be the same.
- The card shows one example row as it will be saved, and says when real rows are added.

**Rows for each run**
- The date of the run can be a column.
- A row outside a repeat is added on every run. Today a row with the page's address would be added only the first time.

**Excel**
- The file page explains that an `.xlsx` file must first be saved as a Google Sheet.

Implementation plan: this continues the teaching loop of phase 3. It builds on `add-condition-paths-tabs-and-google-files` and comes after `add-ai-judged-steps`, because both change the same builder screens. It must be archived after both.

Not included: reading or writing `.xlsx` files, more than one saving step in a workflow, changing the header of an existing Sheet, and choosing a CSV file outside Downloads.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `teaching-loop`: how the user saves values while building, and chooses the file.
- `google-files`: matching columns, the new Sheet's header, and the Excel explanation.
- `workflow-schema`: the date of the run as a value in a row.
- `privacy-compliance`: the column names of a chosen Sheet stay on the device.

## Impact

- Extension: `builder/session.ts`, `builder/log.ts`, `builder/stepList.ts`, `google/choice.ts`, `google/files.ts`, `google/sheet.ts`, `google/pick.ts`, `google/panel.ts`, `lib/protocol.ts` and the builder panel.
- `packages/workflow-schema` and `packages/interpreter`: the reserved value `run_date`.
- `packages/drafting`: the AI names the "Save data" button.
- Web app: text on `/google-file`.
- The backend validates documents with the shared schema, so it must be deployed before the extension is released.
- Decision log: amends 045 (detail d).
- An existing Sheet depends on task 1.1 of `add-condition-paths-tabs-and-google-files`, which still needs a real Google account.
