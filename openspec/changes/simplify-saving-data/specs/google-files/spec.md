# Spec Delta

## ADDED Requirements

### Requirement: The user matches values to columns

For an existing Sheet that has a header, the panel MUST show its column names and, for each value, the column it goes to. It MUST suggest a column whose name is the same apart from case, accents and separators, and leave the others open. A value without a column MUST be matched or left out before the step can be confirmed. Two values MUST NOT go to the same column.

#### Scenario: Other language

- **WHEN** the Sheet has the columns "Nimi" and "Hind" and the step saves "title" and "price"
- **THEN** the user matches "price" to "Hind", and runs write the price there

#### Scenario: Almost the same name

- **WHEN** the Sheet has "Job type" and the step saves "job_type"
- **THEN** "Job type" is already suggested

#### Scenario: Column is missing

- **WHEN** no column fits "seller"
- **THEN** the user can leave it out, or add the column in the Sheet and have the names read again

#### Scenario: Two columns with one name

- **WHEN** the Sheet has two columns named "Price"
- **THEN** neither can be chosen, and the panel says that the name stands there twice

### Requirement: A new Sheet is ready to use

A Sheet that the extension creates MUST have the step's column names in its first row. It MUST be created only when the user confirms the saving step. When the step is dropped or removed later, the Sheet MUST stay, and the panel MUST say so.

#### Scenario: Card cancelled

- **WHEN** the user chooses a new Sheet and cancels the card
- **THEN** no Sheet was created

#### Scenario: Google cannot be reached

- **WHEN** the Sheet cannot be created on confirming
- **THEN** the step is not added, and the card keeps what was entered and offers to try again

### Requirement: Excel files are explained where files are chosen

The file page MUST say, before the user looks for a file, that an Excel file in Drive must first be saved as a Google Sheet, and how.

#### Scenario: User looks for an Excel file

- **WHEN** the user opens the file page to choose a Sheet
- **THEN** the page says that `.xlsx` files are not listed and names the menu "File", "Save as Google Sheets"

## MODIFIED Requirements

### Requirement: Columns are matched by name

In a Sheet, each value MUST go to the column the user matched it to, or else to the column with the step's column name, wherever it stands. An empty sheet MUST get the header first. When a column is missing, nothing MUST be added and the panel MUST name the column.

#### Scenario: Other order and extra columns

- **WHEN** the sheet has "Notes", "Price", "Title" and the step saves "Title" and "Price"
- **THEN** both values stand under their headers and "Notes" stays empty

#### Scenario: Renamed column

- **WHEN** the user renamed "Price" to "Cost" before the next run
- **THEN** no row is added, the rows wait, and the panel says that "Price" is missing

#### Scenario: Matched again

- **WHEN** rows wait because "Price" is missing and the user matches the value to "Cost" on the workflow's page
- **THEN** the waiting rows are added under "Cost"
