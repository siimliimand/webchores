## ADDED Requirements

### Requirement: Schedules survive restarts and extension updates

Alarms MUST be recreated from the stored workflow schedules when Chrome starts and after the extension is updated. A scheduled occurrence MUST NOT be lost because its alarm was cleared by a restart or an update.

#### Scenario: Alarm recreated after restart

- **WHEN** Chrome starts before a workflow's due time
- **THEN** the alarm for the due occurrence exists again without user action

#### Scenario: No occurrence lost after update

- **WHEN** the extension updates between a due time and the end of a late-run window
- **THEN** the occurrence still runs late, because the schedule was reconstructed from stored state

### Requirement: Late runs use the scheduled occurrence's inputs

Each scheduled occurrence MUST be identified by its workflow and its scheduled due time. Inputs with time-relative defaults, such as `previous_month`, MUST be resolved against the scheduled due time, not the moment the run actually starts, and the run result MUST carry the scheduled due time.

#### Scenario: Late run across a month boundary

- **WHEN** a run that was due on 30 April starts late on 2 May and its input defaults to `previous_month`
- **THEN** it fetches March, exactly as it would have on time

### Requirement: Missed occurrences are caught up one by one

When several occurrences of a workflow were missed, each one still inside its late-run window MUST run once, oldest first, and each one outside its window MUST be recorded as `expired-missed`. An occurrence MUST NOT run twice, including across daylight-saving changes.

#### Scenario: Several days missed

- **WHEN** Chrome starts after three missed occurrences of a daily workflow whose late-run window is two days
- **THEN** the oldest occurrence is recorded as `expired-missed` and the other two run, oldest first

#### Scenario: Daylight-saving change

- **WHEN** a due time falls in a local hour that is skipped or repeated by a daylight-saving change
- **THEN** exactly one occurrence is scheduled for that day
