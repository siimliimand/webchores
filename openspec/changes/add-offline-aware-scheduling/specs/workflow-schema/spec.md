## ADDED Requirements

### Requirement: Catch-up policy is declared or derived

A workflow trigger MAY declare `catchUp` as `each` or `latest`. When it is absent, the shared schema package MUST derive it: `each` if any input has a time-relative default, otherwise `latest`. An input with a fixed value MUST NOT make the policy `each`, even when the idempotency key references it. The approval screen MUST state the effective policy in plain words.

#### Scenario: Monthly statement derives each

- **WHEN** a workflow with a `previous_month` input and no `catchUp` is validated
- **THEN** its effective catch-up policy is `each`

#### Scenario: Current report derives latest

- **WHEN** a workflow with no time-relative inputs and no `catchUp` is validated
- **THEN** its effective catch-up policy is `latest`

#### Scenario: Fixed-value input in the key derives latest

- **WHEN** a workflow's only input is an account number with a fixed value, its idempotency key references it, and it declares no `catchUp`
- **THEN** its effective catch-up policy is `latest`

#### Scenario: Explicit value wins

- **WHEN** a workflow declares `catchUp: each` and has no time-relative inputs
- **THEN** its effective policy is `each`
