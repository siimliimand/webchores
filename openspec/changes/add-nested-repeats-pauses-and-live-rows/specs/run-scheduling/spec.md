# Spec Delta

## ADDED Requirements

### Requirement: An occurrence does not start while the same job pauses

When a scheduled occurrence comes due while a run of the same workflow is pausing or doing items, the occurrence MUST NOT start a second run. It MUST be recorded `skipped-duplicate` with the reason that the earlier run is still going on, and the run history MUST name that run.

#### Scenario: Daily schedule and a pause of two days

- **WHEN** a daily workflow's run pauses two days between result pages
- **THEN** the next day's occurrence is recorded as skipped because the earlier run is still going on

### Requirement: A pause longer than the schedule is pointed out

When a repeat's longest pause is longer than the time between two occurrences of the workflow's schedule, the schedule setting and the approval MUST say that occurrences will be skipped while the run pauses.

#### Scenario: Hourly schedule with a pause of 2 hours

- **WHEN** the user sets an hourly schedule for a workflow that pauses 1 to 2 hours between items
- **THEN** the schedule setting says that occurrences are skipped while a run pauses
