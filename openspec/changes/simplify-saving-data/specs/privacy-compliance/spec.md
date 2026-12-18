# Spec Delta

## ADDED Requirements

### Requirement: Column names of a chosen Sheet stay on the device

The column names read from a Google Sheet, and which value goes to which of them, MUST be kept on the device only. They MUST NOT be part of the workflow document, a backup, an export, a run result or an AI request.

#### Scenario: Matched columns

- **WHEN** the user matches "price" to the column "Hind" and the workflow is backed up
- **THEN** the backup holds "price" and does not hold "Hind"

#### Scenario: Next description

- **WHEN** the user describes another element after choosing a Sheet
- **THEN** the AI request holds neither the Sheet's name nor its column names
