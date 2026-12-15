# Spec Delta

## ADDED Requirements

### Requirement: Remembered inputs get their value when the run starts

A remembered input MUST take its stored value when the run starts, not when the run is queued. A run that continues after waiting or after a restart MUST keep the value it started with.

#### Scenario: Two queued runs

- **WHEN** two runs of one workflow are queued while the stored page is 7 and the first succeeds
- **THEN** the second run opens page 8

### Requirement: A workflow with memory has one unfinished run at a time

While a run of a workflow with a remembered input or a `collect` step is running or waiting for the user, another non-diagnostic run of the same workflow MUST stay queued. Runs of other workflows MUST NOT be held back by it.

#### Scenario: First run waits for a sign-in

- **WHEN** Monday's run waits for a sign-in at page 7 and Tuesday's run becomes due
- **THEN** Tuesday's run stays queued until Monday's ends, and another workflow's run can start
