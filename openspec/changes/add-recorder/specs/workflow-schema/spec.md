## ADDED Requirements

### Requirement: Recordings use the schema's vocabulary

A recording MUST be a document defined in the shared schema package, using the same step types and locator forms as workflow schema version 1 plus capture metadata. The interpreter MUST consume a recording's steps without a conversion step between formats.

#### Scenario: Recording validates

- **WHEN** a recording is captured
- **THEN** it validates against the recording schema from the shared package before it can be replayed
