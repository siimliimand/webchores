# Spec Delta

## ADDED Requirements

### Requirement: Rows can go to a file the user chose

On the user's choice, the rows of a `collect` step in `append` mode MUST be saved to a file picked in the browser's file dialog, in any folder. The choice MUST be kept on the device only, separate from the workflow document.

#### Scenario: Restored on another computer

- **WHEN** the workflow is restored on a new device
- **THEN** the approval screen asks for the file again and says that Downloads is used until one is chosen

#### Scenario: New version of the workflow

- **WHEN** the user approves a new version with the same saving step
- **THEN** the chosen file stays chosen

### Requirement: A chosen file keeps what is in it

A run MUST add its new rows at the end of a chosen file and MUST NOT change or remove anything already there. An empty or new file MUST get the header line first. Rows whose key is in the file or in the collection MUST NOT be added.

#### Scenario: User's own note

- **WHEN** the user added a line by hand and the next run finds two new ads
- **THEN** the file holds the user's line unchanged and two more rows

#### Scenario: Address already in the file

- **WHEN** an ad's address is already in the chosen file
- **THEN** it is not added again

#### Scenario: Columns changed by the user

- **WHEN** the user renamed a column in the file before the next run
- **THEN** nothing is written, and the workflow's page says which columns no longer match

### Requirement: Rows wait when a chosen file cannot be written

When a chosen file cannot be written, the run MUST keep its rows on the device and end `succeeded` with a warning that the file is waiting. The panel and the extension's icon MUST show it until the user lets the extension write the file or chooses another. The waiting rows MUST then be written without another run.

#### Scenario: Chrome asks for access again

- **WHEN** Chrome was restarted and no longer allows writing the file at the time of a scheduled run
- **THEN** the run saves its rows on the device and the panel offers one button that allows access and writes them

#### Scenario: File was deleted

- **WHEN** the chosen file no longer exists
- **THEN** the rows wait, and the panel asks the user to choose a file

## MODIFIED Requirements

### Requirement: Memory changes only with a successful run

The next input values and the collected rows MUST be saved in the same storage write as the run's `succeeded` record. A run that ends any other way MUST leave both unchanged. Rows kept as saved progress of an unfinished job are not part of the collection; when the user saves them by hand, they MUST be added to it once and the input values MUST NOT move.

#### Scenario: Failed run is repeated on the same page

- **WHEN** a run on page 7 collects 50 rows and a later step fails
- **THEN** the next run opens page 7 and the collection has no rows from the failed run

#### Scenario: Extension restarts during a run

- **WHEN** the extension restarts after the `collect` step and before the run ended
- **THEN** the finished run adds its rows once and moves the value once

#### Scenario: Rows of a failed job saved by hand

- **WHEN** a job failed with 80 rows found, the user saves them and later continues the job to its end
- **THEN** the file holds those 80 rows once, together with the rows found afterwards

### Requirement: The file matches the collection

In `append` mode, when the user has not chosen a file, the extension MUST write the whole collection to the workflow's file in Downloads before the run ends `succeeded`. If that file cannot be saved, the run MUST end as a failure that names the file, and memory MUST stay unchanged.

#### Scenario: File grows

- **WHEN** the second run adds 50 rows to a collection of 50
- **THEN** the same file now holds one header line and 100 rows

#### Scenario: File was moved or deleted

- **WHEN** the user moved the file away before the next run
- **THEN** the run creates the file again with all rows

#### Scenario: File cannot be saved

- **WHEN** the `downloads` permission was withdrawn
- **THEN** the run fails with a message naming the file, and the next successful run reads the same page
