## ADDED Requirements

### Requirement: A chat connector can draft from a shared recording

A paired user MUST be able to share a masked recording and have a chat app connected to their account draft from it. The connector MUST offer only listing and reading the account's shared recordings, reading the drafting guide, and submitting a draft.

#### Scenario: Draft submitted from Claude

- **WHEN** a connected chat submits a valid workflow for a shared recording
- **THEN** the user's device imports it as an unapproved draft version and shows the approval screen

#### Scenario: Chat tries to schedule

- **WHEN** a connected chat lists the connector's tools
- **THEN** no tool can approve, schedule, run, or read run results

### Requirement: The connector returns validation errors to the chat

A submitted draft that fails schema validation MUST NOT be stored, and its named errors MUST be returned to the chat so it can submit a corrected document.

#### Scenario: Missing expected result

- **WHEN** a submitted draft has a click step without an expected result
- **THEN** the tool answer names that step and error, and no draft is stored
