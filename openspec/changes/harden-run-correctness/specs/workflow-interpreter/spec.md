## ADDED Requirements

### Requirement: An ambiguous locator fails the step

A target that must identify one element (acting steps, single-value `extract` and `assert`) MUST resolve to exactly one visible element. A locator that matches more than one MUST end the step with a report naming the locator and the number of matches, and the interpreter MUST NOT fall through to later locators.

#### Scenario: Download link in every row

- **WHEN** a `download` step's only locator is `role=link[name=Download PDF]` and the page shows that link in three table rows
- **THEN** the step fails with an ambiguity report naming the locator and three matches, and no file is saved

#### Scenario: No fall-through to structural locators

- **WHEN** the first locator matches two elements and a later CSS-path locator matches one
- **THEN** the step fails with an ambiguity report instead of using the CSS-path locator

### Requirement: Scoped targets resolve inside one container

When a target declares `within`, the interpreter MUST first find exactly one visible container with the given role whose text contains the interpolated text, then resolve the target's locators only inside it. No container or several containers MUST fail the step with a report.

#### Scenario: Row of the requested month

- **WHEN** a step scoped to the row containing "October 2026" runs on a table with a "Download PDF" link in every row
- **THEN** the link in the October 2026 row is used

#### Scenario: Month not listed

- **WHEN** no row contains the interpolated month label
- **THEN** the step fails with a not-found report naming the scope

### Requirement: The workflow failure policy is applied

After a step's `onFail` and the workflow's retries are exhausted, the run MUST end as `failed-and-notified`. With `onFailure.then: pause_and_notify` the workflow's schedule MUST also be paused until the user resumes it; with `stop` or no value the schedule MUST continue.

#### Scenario: Pause after failure

- **WHEN** a run of a workflow with `then: pause_and_notify` fails
- **THEN** the run ends as `failed-and-notified` and no further occurrence runs until the user resumes the schedule
