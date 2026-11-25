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
