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
