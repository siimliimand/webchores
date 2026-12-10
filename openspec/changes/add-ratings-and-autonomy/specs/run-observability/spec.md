## MODIFIED Requirements

### Requirement: Success notices are limited by default

Success notices MUST follow the workflow's autonomy level: at levels 0 and 2 every successful run MUST notify, and at level 3 no success notice MUST be sent unless the user turned success notices on for that workflow. Failure, sign-in and missed-run notices MUST always be sent.

#### Scenario: Daily job at the quiet level

- **WHEN** a daily workflow at level 3 succeeds and the user has not turned success notices on
- **THEN** no success email is sent and the run appears in the run history

#### Scenario: Failure still notifies

- **WHEN** the same workflow later fails
- **THEN** a failure notice is sent

#### Scenario: Review level notifies every run

- **WHEN** a workflow at level 2 succeeds for the tenth time
- **THEN** a success notice is sent
