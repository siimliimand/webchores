## ADDED Requirements

### Requirement: Backed-up versions carry their provenance

Every version MUST record once, at creation, where it came from (recording, AI draft and its route, repair, import, sample or restore), and the backup MUST carry that record. Provenance MUST NOT be part of the workflow document and MUST NOT change validation, the diff or approval.

#### Scenario: Copy-and-paste draft backed up

- **WHEN** a version drafted by copy and paste is backed up
- **THEN** the server copy records source ai and route paste

#### Scenario: Restore keeps provenance

- **WHEN** a version drafted on the hosted route is restored on a new device
- **THEN** its provenance still says source ai and route hosted
