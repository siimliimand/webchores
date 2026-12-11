## ADDED Requirements

### Requirement: Origin moves never strand paired devices

The extension MUST default new pairing to the production origin of record, and an origin move MUST keep already-paired devices working — their stored backend URL keeps being served until they unpair and re-pair, or an updated build ships. Unpairing clears the stored URL, so any path back lands on the origin of record.

#### Scenario: A fresh install pairs against the origin of record

- **WHEN** a new extension install with no `backendUrl` setting pairs
- **THEN** it pairs against the production origin of record by default

#### Scenario: An existing paired device survives the move

- **WHEN** the production origin moves while a device holds the previous origin in its settings
- **THEN** the device keeps syncing, and after unpair + re-pair it is paired against the origin of record
