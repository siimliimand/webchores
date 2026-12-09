## MODIFIED Requirements

### Requirement: Missed occurrences are caught up one by one

When occurrences of a workflow were missed, the scheduler MUST apply the workflow's catch-up policy. Under `each`, every occurrence still inside its late-run window MUST run once, oldest first. Under `latest`, only the newest one inside its window MUST run and the older ones MUST end as `skipped-superseded`. Occurrences outside their window MUST end as `expired-missed`. No occurrence MAY run twice, including across daylight-saving changes.

#### Scenario: Several days missed, policy each

- **WHEN** Chrome starts after three missed occurrences of a daily workflow with policy `each` whose late-run window is two days
- **THEN** the oldest occurrence is recorded as `expired-missed` and the other two run, oldest first

#### Scenario: Long weekend, policy latest

- **WHEN** Chrome starts on Tuesday after a daily workflow with policy `latest` and a three-day window missed its Saturday, Sunday and Monday occurrences
- **THEN** only Monday's occurrence runs, and Saturday's and Sunday's end as `skipped-superseded` referring to Monday's

#### Scenario: Daylight-saving change

- **WHEN** a due time falls in a local hour that is skipped or repeated by a daylight-saving change
- **THEN** exactly one occurrence is scheduled for that day

## ADDED Requirements

### Requirement: Default late-run window covers a weekend

When a workflow declares neither `lateRunDays` nor `lateRunHours`, its late-run window MUST be the time until its next occurrence, capped at 7 days. The extension and the backend MUST compute it with the same shared function.

#### Scenario: Weekly job missed over a weekend

- **WHEN** a weekly workflow with no declared window is due on Friday at 18:00 and Chrome next starts on Monday at 08:00
- **THEN** the occurrence runs late instead of expiring

#### Scenario: Daily job

- **WHEN** a daily workflow with no declared window misses a due time
- **THEN** its window ends at the next day's due time
