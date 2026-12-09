## ADDED Requirements

### Requirement: A version may carry a change note

A workflow document MAY carry a plain-text change note of at most 500 characters. The extension MUST show it as text labelled as the author's note, never as markup, and the validator MUST reject a longer note.

#### Scenario: Note shown as text

- **WHEN** a version's change note contains markup such as `<b>`
- **THEN** the approval screen shows the characters literally

#### Scenario: Over-long note

- **WHEN** a document carries a change note of 501 characters
- **THEN** validation fails naming the change note

### Requirement: The diff names every change between two versions

For any two versions of a workflow, the extension MUST compute on the device a list of changes covering added, removed, moved and changed steps (per field), added and removed sites, and changes to trigger, inputs, catch-up and failure policy. Two identical documents apart from the version number MUST produce an empty list.

#### Scenario: Changed locator

- **WHEN** version 3 differs from version 2 only in step `s4`'s locator list
- **THEN** the diff contains exactly one change, naming step `s4` and its target

#### Scenario: Step renamed by id

- **WHEN** a step's id changes but its content does not
- **THEN** the diff reports one step removed and one step added

### Requirement: Approval leads with what changed

When a workflow has a version approved on this device, the approval screen for a newer version MUST show its diff against that approved version before the full view, with added sites and changed effects listed first and marked as warnings.

#### Scenario: Site added in an update

- **WHEN** the user opens approval for a version that adds a site to the previously approved version
- **THEN** the first listed change names the new site and is marked as a warning

#### Scenario: First approval on a device

- **WHEN** no version of the workflow has been approved on this device
- **THEN** the approval screen shows the full view without a diff section

### Requirement: Earlier versions can be compared and restored from the panel

The side panel MUST list every stored version of a workflow with its note and approval date, let the user compare any two, and restore an earlier version. Restoring a version never approved on this device MUST open its approval screen instead.

#### Scenario: Restore approved version

- **WHEN** the user restores version 2, which was approved on this device, while version 3 is current
- **THEN** version 2 becomes current and the change log records the restore

#### Scenario: Restore unapproved version

- **WHEN** the user restores a version that has no approval record on this device
- **THEN** the approval screen for that version opens and nothing is scheduled until it is approved
