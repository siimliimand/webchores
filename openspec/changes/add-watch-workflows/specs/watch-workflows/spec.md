## ADDED Requirements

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

A check that cannot find the list's container, or finds an empty list without `allowEmpty`, MUST end `failed-and-notified` with the reason `broken-page` and MUST pause the workflow's schedule until the user resumes it, whatever its failure policy says.

#### Scenario: Empty inbox allowed

- **WHEN** a workflow with `allowEmpty: true` reads an empty list inside a found container
- **THEN** the check succeeds with no changes

#### Scenario: Container gone

- **WHEN** a workflow with `onFailure.then: stop` cannot find the list's container
- **THEN** the run fails as `broken-page` and no further check runs until the user resumes the schedule
