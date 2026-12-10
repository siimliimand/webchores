## ADDED Requirements

### Requirement: Only page-changed failures are repairable

A repair MUST be offered only when a step fails because its target was not found by any locator, its target was ambiguous, or a Watch list could not be found. Any other failure MUST end the run as before, with no repair offer.

#### Scenario: Element gone

- **WHEN** a click step's locators all match nothing
- **THEN** the run waits with reason page-changed and the side panel offers a repair

#### Scenario: Wrong file type

- **WHEN** a download step's file fails its type check
- **THEN** the run ends failed-and-notified and no repair is offered

### Requirement: A waiting repair restarts the occurrence

A run paused for repair MUST hold the ask-human waiting state until a repair is accepted or its late-run window ends. An accepted repair MUST start the same occurrence again from its first step with the new version and the same inputs.

#### Scenario: Repair approved inside the window

- **WHEN** a monthly run pauses for repair and the user approves the repaired draft two days later inside the window
- **THEN** the occurrence runs from step one with the new version and its original month input

#### Scenario: Window ends unrepaired

- **WHEN** the late-run window ends while the run still waits for repair
- **THEN** the run ends expired-missed

### Requirement: Self-applied repairs change only the failed target

A repair MUST self-apply only if the only difference from the current version is the failed step's target, the new target matches exactly one element with the old target's role and accessible name, the step's expected result passes, and every saved test case passes. A self-applied repair MUST lower the autonomy level by one.

#### Scenario: Renamed CSS class

- **WHEN** a button's class changed, the repaired role locator finds one button with the same role and name, and its expected result passes
- **THEN** the new version is active without approval, the change log records it, and the next notice mentions it

#### Scenario: Repair also edits a later step

- **WHEN** a repaired document changes the failed target and another step's wait
- **THEN** it is stored as an unapproved draft

#### Scenario: Old name unknown

- **WHEN** the old target has no recorded role and name
- **THEN** the repair is stored as an unapproved draft

### Requirement: The user can do the failed step by hand

The repair offer MUST include doing the step by hand. The extension MUST capture exactly one action on the failed step, mask it, and turn it into a draft version, never a self-applied one.

#### Scenario: Hand-over with a named button

- **WHEN** the user clicks a button named "Export" in the automation window after choosing to do the step themselves
- **THEN** a draft version exists whose failed step targets role button named Export

### Requirement: A failed repair has a fixed definition

A repair MUST count as failed when the repaired version's next run fails page-changed at the same step, or when a repair session reaches its attempt limit with no valid proposal. A clean run MUST reset the count.

#### Scenario: Second failed repair pauses

- **WHEN** a workflow's second repair in a row is followed by a page-changed failure at the same step
- **THEN** the schedule pauses and the panel asks the user to record the job again
