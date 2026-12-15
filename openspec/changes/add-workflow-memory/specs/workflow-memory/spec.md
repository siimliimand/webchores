# Spec Delta

## Purpose

Let a workflow carry data from one run to the next on the user's device: a remembered input value, such as the next page to read, and collected rows that grow into one file.

## ADDED Requirements

### Requirement: A remembered input keeps its value between runs

A remembered input MUST use its default on the first run and its stored value on every later run. The stored value MUST survive restarts of Chrome and updates of the extension.

#### Scenario: Next page on the next day

- **WHEN** an input `page` starts at 1 and grows by 1, and two scheduled runs succeed on consecutive days
- **THEN** the first run opens page 1, the second opens page 2, and the stored value is 3

#### Scenario: Value read from the page

- **WHEN** a remembered input takes its next value from the variable `lastId` and a successful run read "A-120" into it
- **THEN** the next run uses "A-120"

### Requirement: Memory changes only with a successful run

The next input values and the collected rows MUST be saved in the same storage write as the run's `succeeded` record. A run that ends any other way MUST leave both unchanged.

#### Scenario: Failed run is repeated on the same page

- **WHEN** a run on page 7 collects 50 rows and a later step fails
- **THEN** the next run opens page 7 and the collection has no rows from the failed run

#### Scenario: Extension restarts during a run

- **WHEN** the extension restarts after the `collect` step and before the run ended
- **THEN** the finished run adds its rows once and moves the value once

### Requirement: Diagnostic runs leave memory unchanged

Trials, self-tests and replays MUST read the current remembered values but MUST NOT change them, add rows to a collection or write its file. A trial MUST show the rows it would have added.

#### Scenario: Trial of a collecting workflow

- **WHEN** a trial run on page 1 reads 50 rows
- **THEN** the panel shows these rows, the stored value stays 1, the collection is empty and no file is written

### Requirement: A value the user sets for one run does not move memory

When the user starts an on-demand run with a different value for a remembered input, the run MUST use that value and MUST leave the stored value unchanged. Rows it collects MUST be added as usual.

#### Scenario: Reading an old page again

- **WHEN** the stored value is 8 and the user starts a run with page 3
- **THEN** the run reads page 3 and the next scheduled run reads page 8

### Requirement: Collected rows are kept and added to

A `collect` step in `append` mode MUST add the run's rows after those already in the collection. When a new version changes the columns, existing rows MUST stay, new columns MUST come last, and missing cells MUST be empty.

#### Scenario: Two days in one collection

- **WHEN** a run adds 50 rows on Monday and another adds 50 on Tuesday
- **THEN** the collection holds 100 rows, Monday's first

#### Scenario: Column added later

- **WHEN** an approved version adds the column "Stock" to a collection with 100 rows
- **THEN** the 100 rows stay with an empty "Stock" cell

### Requirement: Rows with a known key are not added twice

When a `collect` step names key columns, a row whose key values match a row already in the collection, or earlier in the same run, MUST NOT be added. The run log MUST state how many rows were added and how many were skipped.

#### Scenario: Overlapping pages

- **WHEN** a page has 50 rows and 10 of them have a product link that is already in the collection
- **THEN** 40 rows are added and the log says 10 were skipped

### Requirement: The file matches the collection

In `append` mode the extension MUST write the whole collection to the workflow's file before the run ends `succeeded`. If the file cannot be saved, the run MUST end as a failure that names the file, and memory MUST stay unchanged.

#### Scenario: File grows

- **WHEN** the second run adds 50 rows to a collection of 50
- **THEN** the same file now holds one header line and 100 rows

#### Scenario: File was moved or deleted

- **WHEN** the user moved the file away before the next run
- **THEN** the run creates the file again with all rows

#### Scenario: File cannot be saved

- **WHEN** the `downloads` permission was withdrawn
- **THEN** the run fails with a message naming the file, and the next successful run reads the same page

### Requirement: A run can have its own file

In `per_run` mode each successful run MUST write only its own rows to a new file whose name carries the run's local date, and MUST NOT replace an earlier file. These rows MUST NOT be kept in a collection.

#### Scenario: Two runs on one day

- **WHEN** a workflow saving `prices.csv` per run succeeds twice on 15 December 2026
- **THEN** there are two files, both named with `2026-12-15`, and neither replaced the other

### Requirement: An empty list ends or waits, as declared

When a `collect` step's list is found but has no rows, the run MUST follow `onEmpty`. With `stop`, the default, it MUST end as a failure saying there are no more rows and pause the schedule. With `accept`, the step MUST pass, and remembered inputs MUST stay unchanged if the whole run collected no rows.

#### Scenario: Past the last page

- **WHEN** page 21 has an empty list and `onEmpty` is absent
- **THEN** the run reports that there are no more rows, the schedule pauses and the stored value stays 21

#### Scenario: Waiting for a new page

- **WHEN** page 21 has an empty list and `onEmpty` is `accept`
- **THEN** the run succeeds and the next scheduled run opens page 21 again

### Requirement: A missing list is a changed page

When a `collect` step's list cannot be found, or a declared column is found in none of its rows, the run MUST handle it as a changed page that can be repaired. It MUST NOT treat it as an empty list.

#### Scenario: Column disappeared

- **WHEN** the list has 50 rows and none of them has the declared "Price" column
- **THEN** the run reports a changed page and no rows are saved

### Requirement: Collections have a limit that never loses rows

A collection MUST hold at most 10,000 rows and 2 MB. The panel MUST warn from 90% of either limit. A run whose rows do not fit MUST end as a failure that says the collection is full, and MUST NOT remove or cut any row.

#### Scenario: Collection is full

- **WHEN** a collection holds 9,980 rows and a run reads 50 new ones
- **THEN** the run fails as full, the 9,980 rows stay and the panel offers to save the file and start again

### Requirement: The user can see and change memory

The workflow's page MUST show each remembered input's next value, and each collection's row count and last change. The user MUST be able to set or reset the value, save the file again, and clear a collection after a confirmation. These actions MUST be unavailable while a run of the workflow is unfinished.

#### Scenario: Going back

- **WHEN** the next value is 8 and the user sets it to 5
- **THEN** the next run uses 5

#### Scenario: Clearing a collection

- **WHEN** the user confirms clearing a collection of 100 rows
- **THEN** the collection is empty, the file in Downloads is untouched, and the panel says the next run will replace that file

### Requirement: Approval explains memory

The approval screen MUST say, in plain words, what is remembered and how it changes, what is collected, where the file goes, and that changes the user makes in a growing file are lost. For a later version it MUST state the value and the number of rows it continues with.

#### Scenario: New version of a collecting workflow

- **WHEN** the user reviews version 2 while the next page is 8 and the collection has 340 rows
- **THEN** the screen says the workflow continues from page 8 and keeps the 340 rows

### Requirement: Memory stays on the device

Remembered values and collected rows MUST NOT be sent to the backend, included in a workflow backup or export, or written to run logs. Deleting the workflow MUST delete them; files already saved in Downloads MUST stay.

#### Scenario: Nothing leaves the device

- **WHEN** a run collects 50 rows and its result and backup are sent
- **THEN** neither contains a row or a remembered value

#### Scenario: Restored on another computer

- **WHEN** the workflow is restored on a new device
- **THEN** the approval screen says it starts from the default value with an empty collection
