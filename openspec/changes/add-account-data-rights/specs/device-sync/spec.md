## ADDED Requirements

### Requirement: A device outlives its account's deletion

When the backend reports that a device's account was deleted, the extension MUST clear its pairing, stop every sync call, keep all local workflows, schedules and runs, and tell the user once that it continues in local-only mode.

#### Scenario: Paired device after deletion

- **WHEN** the account a device is paired to is deleted and the device next contacts the backend
- **THEN** the device shows itself as unpaired with a one-time notice, makes no further backend calls, and its next scheduled run still happens
