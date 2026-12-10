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

### Requirement: Seen items are committed only when the check succeeds

New items found by a check MUST be added to the device's seen items only when that run ends `succeeded`, in the same storage write as its terminal record. A run that fails, is stopped or is interrupted after comparing MUST leave the seen items unchanged.

#### Scenario: Crash after comparing

- **WHEN** the service worker dies after the `compare` step found two new items and before the run ended
- **THEN** the restarted run reports the same two items once, and later checks do not report them again

#### Scenario: Failed run keeps items new

- **WHEN** a check finds a new item and a later step of the same run fails
- **THEN** the next successful check reports that item

### Requirement: A changed comparison starts a new baseline

When an approved version changes what is compared (the list's source, the item key or the report mode), its first check MUST be a baseline. Any other new version MUST keep the seen items, and the approval screen MUST say which case applies.

#### Scenario: Key changed

- **WHEN** a version that identifies items by order number instead of row text is approved
- **THEN** its first check saves a baseline and sends no change alert

#### Scenario: Schedule changed only

- **WHEN** a version that only changes the check time is approved
- **THEN** the next check reports only items not seen before

### Requirement: Removed items are reported only when asked for

A Watch workflow MUST report items that disappeared since the saved copy only when it declares `report: new_and_removed`; otherwise only new items MUST be reported.

#### Scenario: Item removed, default report

- **WHEN** an item present in the saved copy is missing from the page and the workflow declares no report mode
- **THEN** the check reports no change

### Requirement: A broken page pauses the schedule

A check that cannot find the list's container, or finds an empty list without `allowEmpty`, MUST pause the run as `ask-human` waiting for repair with the reason `page-changed` (kind `list-missing`) instead of ending `failed-and-notified`, and MUST pause the workflow's schedule until a repaired version is active or the user resumes it, whatever its failure policy says.

#### Scenario: Empty inbox allowed

- **WHEN** a workflow with `allowEmpty: true` reads an empty list inside a found container
- **THEN** the check succeeds with no changes

#### Scenario: Container gone

- **WHEN** a workflow with `onFailure.then: stop` cannot find the list's container
- **THEN** the run waits for repair as `page-changed` and no further check runs until the user resumes the schedule

### Requirement: A broken Watch page offers repair

When a Watch check cannot find its list, the side panel MUST offer a repair alongside the existing broken-page report, and the schedule MUST stay paused until a repaired version is active or the user resumes it.

#### Scenario: List container renamed

- **WHEN** a Watch check reports a broken page and the user accepts a repaired draft
- **THEN** the schedule resumes with the new version and the seen-items list is kept
