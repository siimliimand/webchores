## ADDED Requirements

### Requirement: Schema validation is identical on both ends

For a given schema version, the extension and the backend MUST validate workflow documents with the same validator, built from a single source of truth. A document accepted by one end MUST be accepted by the other, and a document rejected by one end MUST be rejected by both. The generated JSON Schema artifact MUST accept every document that validator accepts.

#### Scenario: Parity between extension and backend

- **WHEN** the parity test runs a set of valid and invalid workflow documents through the validator bundled in the extension and the one bundled in the backend
- **THEN** both ends return the same accept or reject decision for every document

#### Scenario: Generated JSON Schema agrees

- **WHEN** the same documents are checked against the generated JSON Schema artifact
- **THEN** every document the shared validator accepts is accepted, and every document the JSON Schema rejects is also rejected by the shared validator
