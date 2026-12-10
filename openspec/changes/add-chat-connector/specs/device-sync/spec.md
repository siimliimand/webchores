## ADDED Requirements

### Requirement: Connector drafts reach the device on its next contact

The heartbeat reply MUST announce pending connector drafts. The device MUST pull them, validate each one itself, import valid ones as unapproved draft versions, discard invalid ones with a visible reason, and acknowledge every draft, after which the server deletes it.

#### Scenario: Device was off

- **WHEN** a draft is submitted while the device is off and Chrome starts the next morning
- **THEN** the first heartbeat reply announces it and the draft appears as an unapproved version

#### Scenario: Draft fails device validation

- **WHEN** a pulled draft fails validation on the device
- **THEN** it is not imported, the panel shows why, and the server no longer holds it
