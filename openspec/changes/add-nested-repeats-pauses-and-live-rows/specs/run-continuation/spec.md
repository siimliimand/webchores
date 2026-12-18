# Spec Delta

## ADDED Requirements

### Requirement: A pause survives restarts

The end of a pause MUST be saved with the run's progress. When Chrome or the extension starts again during a pause, the run MUST go on at the saved time, or at once when that time has passed. The computer MUST NOT be kept awake during a pause.

#### Scenario: Chrome closed during a pause of one hour

- **WHEN** Chrome is closed 10 minutes into a pause of one hour and started again two hours later
- **THEN** the run goes on at once with the next item

#### Scenario: Extension updated during a pause

- **WHEN** the extension is updated while a run pauses for three days
- **THEN** the run goes on when the three days have passed

### Requirement: The user sees and can end a pause

While a run pauses for longer than one minute, the panel MUST show the workflow as pausing, when it goes on, and how far it got. It MUST offer "Go on now" and "Stop". "Go on now" MUST end only the current pause.

#### Scenario: Pausing for two weeks

- **WHEN** a run pauses two weeks between result pages
- **THEN** the workflow's page says "Pausing until 1 January, 14:05 — 3 pages, 87 items done" with "Go on now" and "Stop"

#### Scenario: Go on now

- **WHEN** the user clicks "Go on now"
- **THEN** the next item opens at once and the later pauses stay as set

### Requirement: A nested job continues on every level

The saved progress MUST hold the item and result page of every level. A continued run MUST go on with the first unfinished inner item of the unfinished outer item. Finished items MUST be recognised on each level together with the outer item they belong to.

#### Scenario: Stopped inside an inner list

- **WHEN** a run stops at file 4 of ad 12 and is continued
- **THEN** it opens ad 12, goes on with file 4, and opens none of ads 1 to 11 again

#### Scenario: Same file under two ads

- **WHEN** two ads list a file with the same link
- **THEN** the file is done once for each ad

## MODIFIED Requirements

### Requirement: Unfinished jobs end after a week

An unfinished run MUST continue by itself only within 7 days after its last finished item, not counting the time of planned pauses. After that it MUST end as failed with its progress and rows kept for the user. Progress MUST be deleted when the job succeeds, the user starts over, or the workflow is deleted.

#### Scenario: Back from a long holiday

- **WHEN** Chrome starts 10 days after a job was interrupted
- **THEN** the run is reported as failed and the panel offers to continue it

#### Scenario: Pause of one month

- **WHEN** a run pauses 30 days between result pages and goes on as planned
- **THEN** it goes on, because the pause does not count toward the 7 days
