## ADDED Requirements

### Requirement: Targets may declare a container scope

A step target MAY declare `within` with a container `role` and a `containsText` value that may use input placeholders. Validation MUST check that the placeholders name declared inputs, and the plain-language view MUST describe the scope.

#### Scenario: Scope rendered in plain words

- **WHEN** the user views a step scoped to the row containing `{{monthLabel}}`
- **THEN** the step reads as acting "in the row that contains" the month label

### Requirement: Idempotency keys change with the due time

When a workflow declares `idempotencyKey`, at least one of its placeholders MUST name an input with a time-relative default. Validation MUST reject any other key with an error naming the key.

#### Scenario: Key without a time-relative input

- **WHEN** a workflow declares `idempotencyKey: "report:{{account}}"` and `account` has a fixed value
- **THEN** validation fails and names the idempotency key

#### Scenario: Month key accepted

- **WHEN** a workflow declares `idempotencyKey: "statement:{{month}}"` and `month` defaults to `previous_month`
- **THEN** the key passes validation

### Requirement: The early sign-in check can be switched off

A workflow trigger MAY declare `earlyCheck: false`. When it is absent the early check is on, and the approval screen MUST say whether it is on.

#### Scenario: Early check off

- **WHEN** a workflow declares `trigger.earlyCheck: false`
- **THEN** no early check is made for it, and the approval screen says so
