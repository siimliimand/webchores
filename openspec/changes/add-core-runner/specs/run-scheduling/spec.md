## ADDED Requirements

### Requirement: Schedules survive restarts and extension updates

Alarms MUST be recreated from the stored workflow schedules when Chrome starts and after the extension is updated. No scheduled occurrence MAY be lost because its alarm was cleared by a restart or update while the machine was running inside the late-run window.

#### Scenario: Alarm recreated after restart

- **WHEN** Chrome starts before a workflow's due time
- **THEN** the alarm for the due occurrence exists again without user action

#### Scenario: No occurrence lost after update

- **WHEN** the extension updates between a due time and the end of a late-run window
- **THEN** the occurrence still runs late, because the schedule was reconstructed from stored state
