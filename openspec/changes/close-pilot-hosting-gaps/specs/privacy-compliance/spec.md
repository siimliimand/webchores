## ADDED Requirements

### Requirement: The subprocessor list names every party that sees the data

The published subprocessor list MUST name every party that stores account data or terminates TLS for the backend, including the hosting provider and any proxy or CDN, with its purpose, the data it sees and its location. It MUST be public before the first pilot user's data is stored, and the privacy policy MUST link to it.

#### Scenario: TLS-terminating proxy is listed

- **WHEN** the backend is served through a proxy that terminates TLS
- **THEN** the public subprocessor list names that proxy and states that it sees every request it proxies

#### Scenario: Policy links the list

- **WHEN** a visitor opens the published privacy policy
- **THEN** it links to the subprocessor list at its public URL

### Requirement: Encryption at rest is verified before pilot data

Before the first pilot user's data is stored, the database volume and its backups MUST be verified as encrypted at rest, and the verification MUST be recorded with its date and method in the decision log.

#### Scenario: Backup leaves the host encrypted

- **WHEN** a database backup is copied off the production host
- **THEN** the copied file is encrypted and cannot be restored without the backup key
