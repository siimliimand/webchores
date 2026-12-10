# Repair and Autonomy Specification

## Purpose

Define what happens when a workflow keeps failing: repairs that never widen scope, ratings and saved test cases that gate new versions, and autonomy levels earned with clean runs and lost on failure. Every rule favours stopping over guessing.

## Requirements

### Requirement: A failed step offers repair or hand-over

When a run stops because the page changed, the extension MUST tell the user, send a masked page snapshot to the agent, and show the proposed fix before anything is applied. The user MUST be able to do the step by hand instead; the recorder captures what they did and the agent turns it into a proposal.

#### Scenario: Changed page

- **WHEN** a locator fails because the page changed
- **THEN** the run pauses and a repair proposal is shown to the user

#### Scenario: Step done by hand

- **WHEN** the user chooses to do the step by hand
- **THEN** their actions are captured and turned into a proposed fix

### Requirement: A repair applies itself only under tight conditions

A proposed repair MUST apply itself only when the new target has the same role and the same visible name as the old one and the step's expected result then passes. An applied repair MUST be logged and shown in the next notice. Any other repair MUST become a draft version for on-device approval, and no repair MAY add a site or a write step by itself.

#### Scenario: Safe repair applies itself

- **WHEN** the proposed target has the same role and visible name and the step's expected result passes
- **THEN** the repair applies itself, is logged, and appears in the next notice

#### Scenario: Repair tries to widen scope

- **WHEN** a repair would add a domain or change a step's effect
- **THEN** it cannot self-apply and becomes a draft version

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

### Requirement: Ratings create test cases that gate versions

After a trial or flagged run the user MUST be able to rate the run good, needs a fix or wrong, with an optional note. Each failed or corrected run MUST be saved as a test case, and a new version MUST pass all saved test cases before it can replace the current version.

#### Scenario: Rating saved as a case

- **WHEN** the user rates a run wrong
- **THEN** a test case is saved from that run

#### Scenario: New version blocked

- **WHEN** a new version fails a saved test case
- **THEN** it cannot replace the current version

### Requirement: Autonomy is earned in levels and lost on failure

A read-only workflow MUST reach automatic-with-review after two clean trial runs, sending a notice for every run that the user can flag. After five clean runs with no flags it MUST limit notices to failures and sign-in requests. A workflow MUST fall back one level when a run fails or is flagged, when a new version is approved, or when a site is added, and its current level MUST be visible to the user.

#### Scenario: Quiet after clean runs

- **WHEN** five runs complete cleanly without flags
- **THEN** only failures and sign-in requests notify

#### Scenario: Flagged run demotes

- **WHEN** the user flags a run
- **THEN** the workflow falls back one level and per-run notices resume

### Requirement: A chronically breaking workflow pauses

After two failed repairs of the same workflow, the extension MUST pause the workflow and ask the user to record the job again.

#### Scenario: Second failed repair

- **WHEN** a second repair of the same workflow fails
- **THEN** the workflow is paused and the user is asked to record the job again

### Requirement: Autonomy changes leave a record

The extension MUST record every repair, rating, test-case result, promotion and demotion with its reason, and the workflow's history MUST show them.

#### Scenario: Level change explained

- **WHEN** a workflow's autonomy level changes
- **THEN** the history shows when it changed and why

### Requirement: Read-only workflows use three levels

A read-only workflow MUST be at level 0 (draft), 2 (automatic with review) or 3 (quiet), and "one level" MUST mean one step on that ladder. A newly approved workflow MUST start at level 0, and approving a version that adds a site MUST return it to level 0.

#### Scenario: Failure at level 2

- **WHEN** a level 2 workflow's run fails
- **THEN** the workflow is at level 0 and the reason names the failed run

#### Scenario: New site

- **WHEN** a version that adds a site is approved for a level 3 workflow
- **THEN** the workflow is at level 0

### Requirement: Only the workflow's own outcomes count

A run MUST count as clean only if it succeeded, was not flagged or rated needs-a-fix or wrong, and did not pause to ask the user. A succeeded run left unrated for 24 hours MUST count as clean. Skipped, expired, stopped and replay runs MUST neither count as clean nor demote.

#### Scenario: Computer off

- **WHEN** a level 3 workflow's occurrence ends `expired-missed` because the computer was off
- **THEN** the workflow stays at level 3

#### Scenario: Silent success

- **WHEN** a level 0 workflow's trial run succeeds and the user does not rate it within 24 hours
- **THEN** it counts as one of the two clean trial runs

### Requirement: Test cases state what a new version must do

A test case from a failed run MUST require the new version to succeed on the same inputs and due time. A case from a run rated wrong or needs-a-fix MUST also require that the flagged file or values are not reproduced, or that the run does not succeed when the user said it should have stopped.

#### Scenario: Same wrong file again

- **WHEN** a new version's replay of a wrong-rated case saves a file with the same SHA-256 as the flagged run
- **THEN** the case fails and the approval screen names it

### Requirement: Test cases are replayed at approval and can be retired

The approval screen MUST replay a new or restored version against every active test case, read-only and without notices, and MUST keep approval blocked while any case fails or is still running. The user MAY retire a case; the retirement and its reason MUST be recorded.

#### Scenario: Retired case no longer blocks

- **WHEN** the user retires a failing case with the note "site no longer lists 2024"
- **THEN** approval is possible if the other cases pass, and the history shows the retirement with that note

### Requirement: Flags from the web app can only demote

A flag set in the web app MUST reach the device at its next contact and demote the workflow one level. No message from the server MAY promote a workflow or remove a test case.

#### Scenario: Flag from the run history

- **WHEN** the user flags a level 3 workflow's run in the web app and the device then makes contact
- **THEN** the workflow is at level 2 and the side panel asks the user to rate that run
