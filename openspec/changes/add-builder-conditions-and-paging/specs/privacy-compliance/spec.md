# Spec Delta

## ADDED Requirements

### Requirement: Contents of a chosen file stay on the device

The name and contents of a file the user chose for rows MUST NOT be sent to the AI, the backend or any email, or be included in a workflow backup or export. A file name that the user wrote in an instruction is part of that instruction.

#### Scenario: Session with an existing file

- **WHEN** the user chooses `clients.csv` with 200 rows during a session
- **THEN** no AI request holds a row of it or the name `clients.csv`

### Requirement: A condition's value is not sent to the AI

When the extension evaluates a condition in a session, the value it read MUST be shown only in the panel. The AI MUST get only whether the shown item matched.

#### Scenario: Salary field

- **WHEN** a condition reads a field that shows "2 450 €"
- **THEN** the next AI request says whether it matched and does not contain "2 450"

## MODIFIED Requirements

### Requirement: Page outlines are masked and bounded

A page outline MUST list only visible interactive elements, headings, landmarks, table headers and captions that have a value next to them, with short ids, roles, names and nearby text, with field values replaced by placeholders. A caption's entry MUST say that a value exists and MUST NOT carry the value. The outline MUST carry no selectors, no hidden text and no password field, and MUST stay within its size cap.

#### Scenario: Filled search box

- **WHEN** the outline is built for a page whose search box holds "Acme Ltd"
- **THEN** the box's entry carries a placeholder and the outline contains no "Acme Ltd"

#### Scenario: Password field

- **WHEN** the page has a password field
- **THEN** the outline lists no entry for it

#### Scenario: Caption with a value

- **WHEN** the page shows the caption "Töö tüüp" above "täistööaeg"
- **THEN** the outline has an entry "Töö tüüp" marked as having a value, and that entry does not contain "täistööaeg"
