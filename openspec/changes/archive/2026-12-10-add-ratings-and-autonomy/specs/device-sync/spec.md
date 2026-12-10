## ADDED Requirements

### Requirement: Backups keep test cases, ratings and levels

A workflow's backup MUST include its test cases, ratings and autonomy level, and a restore to another device MUST bring them back with the workflow. A restored level MUST NOT be higher than the level recorded in the backup.

#### Scenario: Restore to a new computer

- **WHEN** a workflow with three test cases at level 3 is restored on a new paired device and approved there
- **THEN** the three cases are present and gate the next version
