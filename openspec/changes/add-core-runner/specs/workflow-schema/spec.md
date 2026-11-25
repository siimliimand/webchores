## ADDED Requirements

### Requirement: Schema validation is identical on both ends

The extension and the backend MUST validate workflow documents against the same schema artifact, built once from a single source of truth. A document accepted by one end MUST be accepted by the other, and a document rejected by one end MUST be rejected by both.

#### Scenario: Parity between extension and backend

- **WHEN** the schema parity test runs a set of valid and invalid workflow documents through both validators
- **THEN** both ends return the same accept or reject decision for every document

#### Scenario: Single source of truth

- **WHEN** a developer changes the workflow format
- **THEN** the change happens in one shared schema package and both ends pick it up without a second copy to maintain
