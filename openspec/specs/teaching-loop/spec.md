# Teaching Loop Specification

## Purpose

Define how the product learns a job from one recording and a short conversation: the agent drafts a workflow, tests the draft itself on read-only replays, asks at most three questions at a time, and offers scheduling only when a fixed readiness checklist passes. A normal run still uses no AI.

## Requirements

### Requirement: Drafts come from the recording and the conversation

The agent MUST build each draft from the user's recording, typed notes and answers, and MUST store it as a draft version of the workflow. Every value the user marked as changing MUST become a named typed input in the draft.

#### Scenario: Marked value becomes an input

- **WHEN** the user marked the statement month as changing during recording
- **THEN** the draft declares a month input and the steps reference it by placeholder

#### Scenario: Draft stored as a version

- **WHEN** drafting finishes
- **THEN** the result is stored as a draft version of the workflow, not as loose output

### Requirement: The agent tests its own draft

The agent MUST replay its draft in the user's browser through the interpreter and compare the result with the recording, repairing and retrying up to a fixed limit. A draft that still fails MUST be shown to the user with a plain report of what failed, never silently discarded.

#### Scenario: Self-test passes

- **WHEN** the self-test replay reproduces the recorded result
- **THEN** the readiness report lists the replay as passed

#### Scenario: Retry limit reached

- **WHEN** the retry limit is reached without a passing replay
- **THEN** the draft is presented with a report naming the step and check that still fail

### Requirement: At most three questions at a time, two of them standing

The agent MUST ask at most three questions at a time. For every fetch workflow it MUST always ask what to do when nothing is found and what to do when several items match, and the answers MUST be stored with the workflow and followed by runs.

#### Scenario: Standing questions answered

- **WHEN** a draft is ready for review
- **THEN** the empty-case and multiple-match answers are recorded with the workflow

#### Scenario: Empty case in a run

- **WHEN** a scheduled run finds nothing to fetch
- **THEN** the run follows the recorded empty-case answer instead of asking again

### Requirement: Readiness is a fixed checklist

The agent MUST offer scheduling only when all readiness criteria pass: inputs named, expected results defined, effects settled with the user's confirmation, the empty and multiple cases answered, the self-test replay passed, and the draft works on two other real items or the user confirms no others exist. The readiness report MUST name each criterion's result.

#### Scenario: A criterion fails

- **WHEN** any readiness criterion fails
- **THEN** scheduling is not offered and the report names the failed criterion

#### Scenario: All criteria pass

- **WHEN** all readiness criteria pass
- **THEN** the side panel offers scheduling

### Requirement: AI cost is recorded and capped

The product MUST record AI cost per workflow and per repair, MUST limit self-test and repair attempts per workflow, and MUST enforce a monthly AI cap per account. Reaching a limit MUST stop AI work for that workflow or month and say so plainly.

#### Scenario: Cost recorded

- **WHEN** any AI call is made for a workflow
- **THEN** its cost is recorded against that workflow

#### Scenario: Monthly cap reached

- **WHEN** the monthly cap is reached
- **THEN** drafting and repair are refused for that account until the next month, with a message that says so
