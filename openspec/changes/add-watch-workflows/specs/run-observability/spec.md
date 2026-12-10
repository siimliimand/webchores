## ADDED Requirements

### Requirement: Watch changes always notify

A succeeded Watch check that found changes MUST get its notice regardless of the default success-notice limit. Baseline checks and checks without changes MUST follow the default limit.

#### Scenario: Third check with a new item

- **WHEN** a daily Watch workflow finds a new item on its third successful check, with success notices at their default
- **THEN** a notice is sent saying one new item was found

#### Scenario: Third check without changes

- **WHEN** the same workflow finds nothing new on its fourth check
- **THEN** no notice is sent and the check appears in the run history

### Requirement: Changed lines leave the device only by choice

A Watch notice MUST carry only the number of changes unless the workflow's email output declares `includeChanges`. Declared lines MUST be capped at 50 lines and 10 KB, MUST be held on the server only until the email is sent (at most 72 hours), and MUST NOT be stored in the run history.

#### Scenario: Default notice

- **WHEN** a Watch workflow without `includeChanges` finds three new items
- **THEN** the run result sent to the backend contains the count and no item text

#### Scenario: Lines deleted after sending

- **WHEN** a notice with changed lines has been accepted by the email provider
- **THEN** the backend holds no copy of those lines
