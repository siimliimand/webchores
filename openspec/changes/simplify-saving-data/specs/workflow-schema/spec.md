# Spec Delta

## ADDED Requirements

### Requirement: A row can hold the date of the run

A step that saves one row of named values MUST be able to use the date on which the run started, in the computer's time zone, written as year-month-day. The name of this value MUST be reserved: an input or a read value with the same name MUST be refused. The date MUST stay the same for the whole run.

#### Scenario: Run over midnight

- **WHEN** a run starts on 17 December at 23:58 and saves its last row after midnight
- **THEN** every row has the date 2026-12-17

#### Scenario: Name taken

- **WHEN** a document declares an input with the reserved name
- **THEN** validation refuses it and names the input
