## ADDED Requirements

### Requirement: The backend persists accounts, devices, workflows and runs

The backend MUST store accounts, devices, workflows, workflow versions, runs and step logs in PostgreSQL, separated per account. The web app and API MUST be able to show a workflow's run history from this data.

#### Scenario: Run history retrievable

- **WHEN** the user opens a workflow's history
- **THEN** its runs and step logs are returned from the backend, restricted to that account

### Requirement: The device registers its schedules

The device MUST tell the backend the schedule of every approved, enabled workflow and MUST withdraw it when the workflow is disabled or deleted or the device is unpaired. The backend MUST expect runs only for registered schedules, per device, and MUST match each result to its expected run by workflow and scheduled due time.

#### Scenario: Disabled workflow produces no missed-run email

- **WHEN** the user disables a workflow's schedule and a former due time passes
- **THEN** the backend expects no run and sends no missed-run email

#### Scenario: Late result matched to its own occurrence

- **WHEN** a result arrives after the backend already sent a missed-run email for that occurrence
- **THEN** the result is stored against that occurrence and the run history shows the real outcome

### Requirement: Notification email delivery is monitored

Run notices and failure, sign-in and missed-run emails MUST be sent from the product's own domain through the transactional email provider, and delivery failures MUST be logged and surfaced to us instead of disappearing.

#### Scenario: Delivery failure is visible

- **WHEN** the email provider reports a bounce or rejection for a notification
- **THEN** the failure is logged with the recipient and reason so it can be acted on
