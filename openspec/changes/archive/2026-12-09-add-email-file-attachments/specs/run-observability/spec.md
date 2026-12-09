## ADDED Requirements

### Requirement: Attachment notices are not limited

A workflow whose email notice attaches a file MUST get that notice after every successful run, regardless of the default success-notice limit.

#### Scenario: Third success with attachment

- **WHEN** a workflow with an attachment succeeds for the third time with success notices otherwise at their default
- **THEN** the third notice is sent with the file attached
