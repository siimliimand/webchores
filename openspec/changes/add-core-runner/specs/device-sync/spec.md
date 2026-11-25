## ADDED Requirements

### Requirement: The backend persists the version 1 data objects

The backend MUST store accounts, devices, workflows, workflow versions, runs and step logs in PostgreSQL, separated per account. The web app and API MUST be able to show a workflow's run history from this data.

#### Scenario: Run history retrievable

- **WHEN** the user opens a workflow's history
- **THEN** its runs and step logs are returned from the backend, restricted to that account

### Requirement: Email delivery is monitored

Missed-run and sign-in emails MUST be sent from the product's own domain through the transactional email provider, and delivery failures MUST be logged and surfaced to us instead of disappearing.

#### Scenario: Delivery failure is visible

- **WHEN** the email provider reports a bounce or rejection for a notification
- **THEN** the failure is logged with the recipient and reason so it can be acted on
