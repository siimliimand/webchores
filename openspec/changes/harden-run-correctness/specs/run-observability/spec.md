## ADDED Requirements

### Requirement: Success notices are limited by default

For each approved version of a workflow, success notices MUST be sent for the first two successful runs only, unless the user turns them on for that workflow. Failure, sign-in and missed-run notices MUST always be sent.

#### Scenario: Daily job after two runs

- **WHEN** a daily workflow succeeds for the third time under the same version and the user has not turned success notices on
- **THEN** no success email is sent and the run appears in the run history

#### Scenario: Failure still notifies

- **WHEN** the same workflow later fails
- **THEN** a failure notice is sent
