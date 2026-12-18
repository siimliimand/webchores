# Spec Delta

## ADDED Requirements

### Requirement: A chosen file gets each row when its item is finished

In a real run, a chosen CSV file MUST get an item's row when the item is finished, not when the run ends. Rows that were written MUST stay when the run fails or is stopped. A file in Downloads MUST be written when the run ends, also when it fails or is stopped, with the rows found until then.

#### Scenario: Chosen file during a long run

- **WHEN** a run with a chosen file is at item 40 of 300
- **THEN** the file already holds the rows of items 1 to 39

#### Scenario: Downloads after a failure

- **WHEN** a run that saves to Downloads fails after 12 rows
- **THEN** the file in Downloads holds those 12 rows and the panel says that the run failed

## MODIFIED Requirements

### Requirement: Memory changes only with a successful run

The next input values MUST be saved in the same storage write as the run's `succeeded` record, and a run that ends any other way MUST leave them unchanged. A row MUST join the collection when it was written to its file, whatever the run's end, so that a later run does not add it again.

#### Scenario: Failed run is repeated on the same page

- **WHEN** a run on page 7 writes 50 rows and a later step fails
- **THEN** the next run opens page 7 again and adds none of those 50 rows a second time

#### Scenario: Extension restarts during a run

- **WHEN** the extension restarts after a row was written and before the run ended
- **THEN** the row stands in the file once and the value moves once, when the run succeeds

#### Scenario: Rows of a stopped job

- **WHEN** a job is stopped after 80 rows were written and is later continued to its end
- **THEN** the file holds those 80 rows once, together with the rows found afterwards
