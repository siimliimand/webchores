# Spec Delta

## Purpose

Lets a workflow add the rows it collected to a Google Sheet or Google Doc the user picked, without changing anything else in the file and without adding a row twice.

## ADDED Requirements

### Requirement: Google is connected only when the user asks

The extension MUST ask for access to a Google account only after the user chooses a Google file as a destination or asks to connect again. A scheduled run MUST NOT open a Google sign-in. Everything that does not use Google MUST work without it.

#### Scenario: First Google file

- **WHEN** the user chooses "Google Sheet" for a row and has never connected Google
- **THEN** the panel says what access is for, and Google's own consent opens after the user's click

#### Scenario: Consent refused

- **WHEN** the user closes Google's consent
- **THEN** the panel still offers the other destinations and no step is added

### Requirement: The user picks or creates the file

The user MUST be able to pick an existing Google Sheet or Google Doc, or have a new one created. For a Sheet with several sheets the user MUST choose one. The panel MUST show the name of the file and, for a Sheet, of the chosen sheet. The choice MUST be changeable on the workflow's page.

#### Scenario: Existing Sheet

- **WHEN** the user picks "Job ads" and its sheet "2026"
- **THEN** the card shows both names and the step can be confirmed

#### Scenario: Excel file in Drive

- **WHEN** the user picks an `.xlsx` file
- **THEN** it is not accepted, and the panel says how to save it as a Google Sheet

#### Scenario: Other Google account

- **WHEN** the file was picked with an account that is not the connected one and cannot be opened
- **THEN** the panel names the problem and asks again

### Requirement: The chosen Google file stays on the device

Which Google file a step uses MUST be kept on the device only, separate from the workflow document. It MUST NOT be part of a backup, an export, a run result or a log. A new version of the workflow with the same saving step MUST keep the choice.

#### Scenario: Restored on another computer

- **WHEN** the workflow is restored on a new device
- **THEN** approval says that a Google file must be chosen, and rows wait on the device until it is

### Requirement: Only additions at the end

A run MUST add rows only after the last filled row of the chosen sheet, or lines at the end of the chosen Doc. It MUST NOT change, move or remove anything already there.

#### Scenario: User's own rows

- **WHEN** the user added rows and colours by hand and the next run finds two new ads
- **THEN** everything in the sheet is unchanged and two rows follow

#### Scenario: Document

- **WHEN** a run collects three rows for a Doc
- **THEN** three lines follow the existing text

### Requirement: Columns are matched by name

In a Sheet, values MUST go to the columns whose header has the step's column names, in whatever order they stand. An empty sheet MUST get the header first. When a column is missing, nothing MUST be added and the panel MUST name the column.

#### Scenario: Other order and extra columns

- **WHEN** the sheet has "Notes", "Price", "Title" and the step saves "Title" and "Price"
- **THEN** both values stand under their headers and "Notes" stays empty

#### Scenario: Renamed column

- **WHEN** the user renamed "Price" to "Cost" before the next run
- **THEN** no row is added, the rows wait, and the panel says that "Price" is missing

### Requirement: Page text stays text in Google files

A value from a page MUST be written as plain text and MUST NOT become a formula. A column the user marked as a number MUST be written as a number when the value can be read as one, and as text otherwise.

#### Scenario: Text that looks like a formula

- **WHEN** a title on the page is `=IMPORTXML("http://x","//a")`
- **THEN** the cell shows that text and nothing is fetched

### Requirement: Rows are added after the run succeeded

Rows MUST be sent to Google only when all steps of the run have succeeded, whatever the position of the saving step. Failed, stopped, test and trial runs, and building a workflow, MUST NOT add rows. The saving step's card and the approval MUST say this.

#### Scenario: Later step fails

- **WHEN** a run collects 20 rows and a step in the third tab fails
- **THEN** the Google file is unchanged

#### Scenario: Building the step

- **WHEN** the user confirms a saving step in a session
- **THEN** the card shows the row as it would be added and the file is unchanged

### Requirement: A row is added once

Repeating an attempt whose outcome is unknown MUST NOT add its rows again. Rows whose key is already in the workflow's collection MUST NOT be added.

#### Scenario: Answer lost

- **WHEN** Google added 50 rows but the connection broke before the answer arrived
- **THEN** the next attempt finds that they are there and adds none of them

#### Scenario: Extension restarts

- **WHEN** Chrome closes between adding the rows and recording the run
- **THEN** the rows stand in the file once after the run is recorded

### Requirement: Rows wait when Google cannot be reached

When rows cannot be added, the run MUST keep them on the device and end `succeeded` with a warning. Short problems MUST be tried again without the user. When the user is needed, the panel and the icon MUST show it, with the reason and one action. Waiting rows MUST be added without another run.

#### Scenario: Offline for an hour

- **WHEN** there is no connection at the end of a run and it returns an hour later
- **THEN** the rows are added without a click

#### Scenario: Access withdrawn

- **WHEN** the user removed the extension's access in the Google account
- **THEN** the rows wait, and after "Connect again" they are added

#### Scenario: File deleted

- **WHEN** the file is in the bin or no longer shared with the user
- **THEN** the rows wait and the panel asks for another file

### Requirement: Google can be disconnected

Settings MUST show whether Google is connected and offer to disconnect. Disconnecting MUST withdraw the extension's access at Google and delete what the device keeps for it. Files and waiting rows MUST stay.

#### Scenario: Disconnect

- **WHEN** the user disconnects while a workflow still adds rows to a Sheet
- **THEN** the panel names that workflow first, and after confirming, its next rows wait on the device
