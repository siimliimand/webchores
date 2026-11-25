# Watch Workflows Specification

## Purpose

Define scheduled page monitoring: a Watch workflow opens a page on a schedule, reads a list, table or section, and compares it with the last saved copy. Seen items live on the device, the first check is a baseline, and a broken page is never reported as "no changes".

## Requirements

### Requirement: The first check is a baseline

A Watch workflow's first check MUST store the page's list or section as the baseline and MUST NOT report changes or send alerts.

#### Scenario: Baseline set

- **WHEN** a Watch workflow runs for the first time
- **THEN** it saves the baseline and sends no alert

### Requirement: Seen items are stored on the device

The set of already-seen items MUST be stored on the device, so that a restart of Chrome or the extension cannot cause the same item to be reported twice.

#### Scenario: No duplicate alert after restart

- **WHEN** Chrome restarts between two scheduled checks
- **THEN** items seen before the restart are not reported again

### Requirement: Changes are detected against the saved copy

On each scheduled check the workflow MUST compare the freshly read list or section with the last saved copy, report what changed, and save a copy or alert the user according to the workflow's output settings.

#### Scenario: New row appears

- **WHEN** a scheduled check finds items that are not in the saved copy
- **THEN** the workflow reports the new items and follows its output settings

### Requirement: A broken page is not reported as no changes

If the list, table or section can no longer be found or read, the workflow MUST report a broken page and pause for repair. It MUST NOT report "no changes".

#### Scenario: List missing

- **WHEN** a check cannot find the expected list on the page
- **THEN** the workflow reports a broken page instead of reporting no changes

### Requirement: Monitoring happens only on schedule

A Watch workflow MUST check the page only at its scheduled times or on demand. It MUST NOT keep the page open in the background or observe the user's browsing.

#### Scenario: Check on schedule only

- **WHEN** no scheduled check is due
- **THEN** the workflow performs no page reads
