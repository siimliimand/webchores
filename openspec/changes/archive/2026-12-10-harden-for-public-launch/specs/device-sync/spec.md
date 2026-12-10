## ADDED Requirements

### Requirement: Workflow changes on the server are recorded with the change

Every backup, restore, reported approval, schedule move and workflow deletion MUST write its audit entry in the same transaction as the change itself.

#### Scenario: Backup write fails

- **WHEN** storing a backed-up version fails
- **THEN** no audit entry for it exists

#### Scenario: Schedule moves to a second device

- **WHEN** approving a workflow on a second device moves its schedule there
- **THEN** one schedule-moved entry names both devices' ids
