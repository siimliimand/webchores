## ADDED Requirements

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
