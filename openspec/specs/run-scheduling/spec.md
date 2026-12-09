# Run Scheduling Specification

## Purpose

Define how runs are triggered and timed on the device: local alarms with due times and late-run windows, on-demand runs, keep-awake during runs, and a rate cap per site. There are no background page watchers in version 1; page monitoring is a scheduled Watch workflow.

## Requirements

### Requirement: Schedules are local alarms with a late-run window

A scheduled workflow MUST run from a local alarm at its due time in the workflow's timezone. If the computer or Chrome was off at the due time, the run MUST start when Chrome next starts, as long as that moment is inside the workflow's late-run window.

#### Scenario: Computer was off

- **WHEN** Chrome starts four days after a monthly due time whose late window is five days
- **THEN** the missed occurrence starts as a late run

#### Scenario: Late window expired

- **WHEN** Chrome starts after the late-run window has passed
- **THEN** the occurrence is not run and is recorded as expired so the backend can notify the user

### Requirement: Runs can be started on demand

The user MUST be able to start a workflow at any time from the side panel. An on-demand run MUST follow the same checks and reporting as a scheduled run.

#### Scenario: Run on demand

- **WHEN** the user presses the run button in the side panel
- **THEN** the workflow is queued and executed under the same checks and reporting as scheduled runs

### Requirement: The computer is kept awake only during a run

While a run is active the extension MUST hold a keep-awake (`chrome.power`) and MUST release it when the run ends. The extension MUST NOT attempt to wake a sleeping computer.

#### Scenario: Sleep prevented during a run

- **WHEN** a run is active and the computer would sleep
- **THEN** the computer stays awake until the run ends, and normal sleep resumes afterwards

### Requirement: No background page watching in version 1

The extension MUST NOT watch open tabs or listen for page changes in the background. Monitoring a page for changes MUST be implemented only as a scheduled Watch workflow that opens the page itself on a schedule.

#### Scenario: No tab listeners

- **WHEN** the extension is installed and the user browses normally
- **THEN** no background listener reacts to the user's page loads or tab events

### Requirement: Runs per site are rate limited

The extension MUST enforce a cap on runs per site per hour. A trigger arriving above the cap MUST be held in the queue, not dropped.

#### Scenario: Cap reached

- **WHEN** more runs for one site are requested than the hourly cap allows
- **THEN** the excess runs wait in the queue and the user can see them there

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

### Requirement: Default late-run window covers a weekend

When a workflow declares neither `lateRunDays` nor `lateRunHours`, its late-run window MUST be the time until its next occurrence, capped at 7 days. The extension and the backend MUST compute it with the same shared function.

#### Scenario: Weekly job missed over a weekend

- **WHEN** a weekly workflow with no declared window is due on Friday at 18:00 and Chrome next starts on Monday at 08:00
- **THEN** the occurrence runs late instead of expiring

#### Scenario: Daily job

- **WHEN** a daily workflow with no declared window misses a due time
- **THEN** its window ends at the next day's due time

### Requirement: On-demand runs accept inputs

An on-demand run MUST let the user set the workflow's inputs, prefilled with the values the next scheduled occurrence would use. Time-relative inputs MUST accept an explicit value, such as a specific month.

#### Scenario: Fetch a missed month

- **WHEN** the user starts an on-demand run and sets the month to one that expired while the computer was off
- **THEN** the run fetches that month

### Requirement: A deliberate re-run is confirmed, not skipped

When an on-demand run's idempotency key already succeeded on the device, the extension MUST ask the user whether to fetch again instead of ending the run as `skipped-duplicate`. A confirmed re-run MUST run and be recorded as a re-run. Scheduled runs MUST never bypass the key.

#### Scenario: File deleted by the user

- **WHEN** the user starts an on-demand run for a month that was already fetched and confirms
- **THEN** the run executes and its record marks it as a re-run

### Requirement: Occurrences start when a schedule is enabled

Each schedule MUST record when it was enabled on the device (approval of a new, restored or imported workflow, or resuming a paused schedule). Catch-up MUST NOT consider due times before that moment.

#### Scenario: Restored workflow does not fetch backwards

- **WHEN** a monthly workflow with catch-up policy `each` is restored and approved on a new device
- **THEN** no occurrence due before the approval runs or is recorded as missed

### Requirement: A pending occurrence runs the current version

An occurrence that has not started when a new version is approved MUST run with the new version, keeping its own due time and due-time inputs. A changed trigger MUST apply only to due times after the new version's approval.

#### Scenario: New version approved during a late window

- **WHEN** a new version is approved while an occurrence waits to run late
- **THEN** the occurrence runs with the new version and its original due-time inputs
