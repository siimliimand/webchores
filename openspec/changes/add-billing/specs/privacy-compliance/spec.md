## ADDED Requirements

### Requirement: The payment provider is a listed subprocessor

The published subprocessor list MUST name the payment provider, its purpose, the data it receives and its location before the first charge is taken through it.

#### Scenario: List before first charge

- **WHEN** the first checkout is offered in production
- **THEN** the subprocessor page lists the payment provider

### Requirement: Deleting an account cancels its subscription first

Account deletion MUST cancel the account's subscription at the payment provider before any account data is deleted, and a failed cancellation MUST fail the deletion job so that it retries, rather than delete the account while charges continue.

#### Scenario: Provider unreachable

- **WHEN** an account with an active subscription is deleted while the provider is unreachable
- **THEN** no account data is deleted and the job retries
