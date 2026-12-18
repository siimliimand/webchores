# Spec Delta

## ADDED Requirements

### Requirement: Saving is offered when there is something to save

While the session waits and a confirmed step has read a value, the panel MUST show "Save data", inside and outside a repeat. In an open repeat it MUST be shown also before a value is read, because each item's address can be saved, with a note on how to save more. When values were read and nothing saves them, the panel MUST say so beside the button. "Save data" MUST NOT need an AI request.

#### Scenario: First value read

- **WHEN** the user confirms the step that reads the price
- **THEN** "Save data" is shown with the note that "price" is not saved yet

#### Scenario: Nothing read

- **WHEN** no value was read and no repeat is open
- **THEN** "Save data" is not shown

#### Scenario: Open repeat with only a condition

- **WHEN** a repeat is open and its steps open the item and check a condition, and no value was read
- **THEN** "Save data" is shown, with the note that only the address and the date can be saved so far

#### Scenario: Asked in words

- **WHEN** the user describes a picked element with "save this to my Google Sheet"
- **THEN** no file is chosen by the AI, and its answer names the "Save data" button

### Requirement: One row is saved for each item or each run

A saving step made in an open repeat MUST add one row for each item. One made outside a repeat MUST add one row for each run, also when the same values were saved before. The card MUST say which of the two applies. The row MUST be able to hold the read values, the page's address and the date of the run.

#### Scenario: Price every day

- **WHEN** a workflow without a repeat saves the date, the price and the page's address, and runs on three days with the same price
- **THEN** three rows are saved

#### Scenario: Ads seen before

- **WHEN** a repeat saves each ad's address and the next run finds 2 new ads among 30
- **THEN** two rows are added

### Requirement: The card shows what will be saved

Before a saving step is confirmed, its card MUST show the name of the file, every column, and one example row with the values of the shown page. It MUST say that real rows are added only after a run has succeeded. The user MUST be able to leave a value out.

#### Scenario: Example row

- **WHEN** the shown product is "Lamp" for "19,90 €" and the user saves both values to a Sheet
- **THEN** the card shows one row with "Lamp" and "19,90 €" under the Sheet's column names

#### Scenario: Value left out

- **WHEN** the user clears the tick at "Lamp"'s address
- **THEN** the example row and the saved rows have no address

### Requirement: A saving step can be changed

While the session waits, the user MUST be able to open the card of the saving step again and change its file and columns. A value read later MUST be offered there. The session MUST NOT have two saving steps.

#### Scenario: Value read afterwards

- **WHEN** the user saved title and price and then reads the seller in the same repeat
- **THEN** the panel says that "seller" is not saved, and adding it on the card saves it in the same row

#### Scenario: Value of another repeat

- **WHEN** a value was read in a repeat that has ended and the saving step is in a later one
- **THEN** the value is not offered as a column

## MODIFIED Requirements

### Requirement: The user chooses the file for rows

Before a step that saves rows can be confirmed, the card MUST ask where the rows go: a new Google Sheet, an existing Google Sheet, a Google Doc, or a CSV file in Downloads. For a Google file the user MUST choose or create the file on the card, and the step MUST NOT be confirmed without it. The choice MUST be changeable later on the workflow's page.

#### Scenario: New Google Sheet

- **WHEN** the user chooses a new Google Sheet with the name "Lamp prices" and confirms
- **THEN** the Sheet exists with the column names in its first row, and the panel offers to open it

#### Scenario: Existing Google Sheet

- **WHEN** the user picks the Google Sheet "Job ads"
- **THEN** the card names it and its sheet, and shows the example row under its column names

#### Scenario: File page closed

- **WHEN** the user closes the file page without choosing
- **THEN** the card still asks for the file and nothing is added to the workflow

#### Scenario: Google not connected

- **WHEN** the user closes Google's consent
- **THEN** the card stays open with what was entered, and a CSV file can be chosen instead

#### Scenario: Build without Google

- **WHEN** the extension was built without Google settings
- **THEN** the card offers only the CSV file

#### Scenario: Workflow finished

- **WHEN** the session ends with a draft whose saving step has a Google file
- **THEN** approval names that file and does not ask for it again
