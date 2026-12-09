## ADDED Requirements

### Requirement: Users delete their own account

A signed-in user MUST be able to delete their account from the web app after re-entering their password, and their second factor if enrolled. Deletion MUST remove the account, devices, workflows, versions, runs, step logs, schedules and email records in one step, and revoke every session and device token.

#### Scenario: Complete deletion

- **WHEN** a user confirms account deletion with a valid password and second factor
- **THEN** no row referring to the account remains in any backend table, and their sessions and device tokens no longer authenticate

#### Scenario: Session alone is not enough

- **WHEN** a request to delete the account carries a valid session but no fresh password check
- **THEN** the request is refused and nothing is deleted

### Requirement: Users can delete their run history

A user MUST be able to delete all their run results and step logs without deleting the account. Expected runs whose results were deleted MUST NOT be reported afterwards as missed or as discrepancies.

#### Scenario: History deleted

- **WHEN** a user deletes their run history
- **THEN** their run list is empty, and no missed-run email or reconciliation discrepancy follows for those runs

### Requirement: Users can download their data

A user MUST be able to download, after the same re-authentication, one file containing everything the backend holds for their account. The export MUST NOT be stored on the server.

#### Scenario: Export contents

- **WHEN** a user downloads their data
- **THEN** the file contains their profile, devices, every workflow version, runs, step logs and settings, and no other account's data

### Requirement: Deletions are recorded without personal data

Each deletion MUST leave a record of when it happened, what kind it was and how many rows it removed. The record MUST NOT contain the email address, account id or any other identifier of the deleted user.

#### Scenario: Deletion record

- **WHEN** an account is deleted
- **THEN** the deletion log gains one entry with time and row counts and no identifier of the user
