# Spec Delta

## ADDED Requirements

### Requirement: The Sheet is checked on the device, and only its header names may go to the AI

Comparing a chosen Sheet's header with a saving step, and finding an item's row, MUST happen on the device. The key column, data rows and any other content of the Sheet MUST NOT be sent to an AI or to our server. The header names of row 1 MAY be sent to the AI only after the user pressed "Let the AI suggest the matching" for that Sheet, and only with the step's own column names and the user's instruction. The request MUST NOT carry the file's id or title, and the names MUST NOT be stored by our server.

#### Scenario: Sheet with other columns, no consent

- **WHEN** the panel shows the differences between a Sheet's header and the step's columns and the user has not pressed the button
- **THEN** no AI request and no server request carries the Sheet's column names

#### Scenario: User asks the AI to suggest

- **WHEN** the user presses "Let the AI suggest the matching"
- **THEN** one request carries the header names of row 1 and the step's column names, and nothing else from the Sheet

## MODIFIED Requirements

### Requirement: Adding to a Google file is the only change a run makes

A workflow MUST be able to change something outside the device only in a Google file the user chose on that device: adding rows or lines, filling empty cells of rows it adds or finds by key, overwriting columns the user allowed, and adding header cells the user agreed to. Steps on websites MUST stay read-only. A workflow document, a server message, the AI or a repair MUST NOT choose or change the file.

#### Scenario: Harmful version

- **WHEN** a version pushed through a stolen account declares a Google destination
- **THEN** it runs only after approval on the device, and writes nothing until the user picks a file there

#### Scenario: Write step on a website

- **WHEN** a workflow with a Google destination also contains a step with `effect: write`
- **THEN** the interpreter refuses to run it and names the step

#### Scenario: Overwriting appears in a new version

- **WHEN** a new version allows overwriting a column that the approved version did not
- **THEN** the approval names that column as a change before the version can run

### Requirement: The exception to read-only is disclosed

The store listing, the privacy policy, the terms, Google's consent text and the first-run guide MUST say that a workflow can add rows to a Google file the user picks and fill empty cells while it runs, that filled cells change only in allowed columns, what is sent, and how to disconnect, before a release offers it. They MUST keep saying that websites are only read.

#### Scenario: Release check

- **WHEN** a build that writes to Google files while runs go on is prepared for release
- **THEN** the claims audit finds no text that says rows are added only at the end of a successful run, or that the product only adds rows
