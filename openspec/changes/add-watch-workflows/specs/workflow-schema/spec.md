## ADDED Requirements

### Requirement: Watch workflows declare one comparison

A document with `kind: watch` MUST contain exactly one `compare` step whose `source` names a list or table filled by an earlier `extract` step, and whose `key` fields, if given, exist in that table. A `fetch` document MUST NOT contain a `compare` step.

#### Scenario: Compare reads a later extract

- **WHEN** a Watch document's `compare` step names a variable that an `extract` step fills after it
- **THEN** validation fails naming the `compare` step

#### Scenario: Compare in a Fetch workflow

- **WHEN** a `fetch` document contains a `compare` step
- **THEN** validation fails naming the step

### Requirement: Watch workflows need no idempotency key and catch up once

A Watch document MUST NOT declare an `idempotencyKey` or `catchUp: each`; its catch-up policy MUST be `latest`, and the time-relative key rule for Fetch workflows MUST NOT apply to it.

#### Scenario: Watch with catch-up each

- **WHEN** a Watch document declares `catchUp: each`
- **THEN** validation fails naming the trigger

#### Scenario: Valid Watch without a key

- **WHEN** a Watch document has a schedule, one `extract` of a table and a `compare` on it, and no idempotency key
- **THEN** the document validates and the plain-language view says what is watched
