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

### Requirement: The self-test compares the replay with the recording

The self-test MUST replay the draft with the recorded input values and compare each step with the recording: a page on the same host and path, every expected result met, a file of the recorded type and 0.5 to 2 times its size, and equal extracted values. The report MUST name the first step and check that differ.

#### Scenario: Wrong file type

- **WHEN** the replay downloads an HTML error page where the recording downloaded a PDF
- **THEN** the self-test fails naming the download step and the file-type check

### Requirement: At most three questions at a time, two of them standing

The agent MUST ask at most three questions at a time. For every fetch workflow it MUST always ask what to do when nothing is found and what to do when several items match, and the answers MUST be stored with the workflow and followed by runs.

#### Scenario: Standing questions answered

- **WHEN** a draft is ready for review
- **THEN** the empty-case and multiple-match answers are recorded with the workflow

#### Scenario: Empty case in a run

- **WHEN** a scheduled run finds nothing to fetch
- **THEN** the run follows the recorded empty-case answer instead of asking again

### Requirement: Readiness is a fixed checklist

The agent MUST offer scheduling only when all readiness criteria pass: inputs named, expected results defined, effects settled with the user's confirmation, the empty and multiple cases answered, the self-test replay passed, and the draft works on two other real items or the user confirms no others exist, or the workflow declares no inputs. A download step defines its own result: it fails when no file arrives. The readiness report MUST name each criterion's result.

#### Scenario: A criterion fails

- **WHEN** any readiness criterion fails
- **THEN** scheduling is not offered and the report names the failed criterion

#### Scenario: All criteria pass

- **WHEN** all readiness criteria pass
- **THEN** the side panel offers scheduling

### Requirement: The readiness gate applies to taught workflows

Scheduling MUST be offered only when readiness passes for workflows whose first version came from a recording or a drafting route. For imported files and the bundled sample, the readiness report MUST be shown but MUST NOT block scheduling.

#### Scenario: Recorded workflow not ready

- **WHEN** a workflow drafted from a recording has no self-test result
- **THEN** the side panel shows the readiness report and no schedule option

#### Scenario: Imported workflow

- **WHEN** a hand-authored file is imported, approved and has no self-test result
- **THEN** the schedule option is offered and the report shows the missing criterion

### Requirement: The user chooses when a workflow runs by itself

The side panel MUST let the user choose, for an approved workflow, that it runs only on demand or every day, week or month at a chosen time, and MUST show the choice and the next run in plain words. The choice MUST NOT create a new version or discard readiness evidence, approval or autonomy level. Turning the schedule off MUST always be possible.

#### Scenario: Approved workflow gets a schedule

- **WHEN** the user picks every month, day 1, 09:00 for an approved workflow that passed readiness
- **THEN** the workflow runs at that time without further action, and no new version exists

#### Scenario: Restoring an older version

- **WHEN** the user restores an older version after choosing a schedule
- **THEN** the workflow keeps running at the chosen time

### Requirement: Readiness evidence belongs to one version

Self-test results, trial confirmations and effect confirmations MUST be stored for one workflow version, and a new version MUST start with no evidence.

#### Scenario: New version after readiness

- **WHEN** a ready workflow gets a new draft version that changes one locator
- **THEN** the new version's report shows the self-test and both trial items as missing

### Requirement: Trial items are confirmed by the user

The "two more items pass" criterion MUST pass only after two on-demand runs with input values different from the recording succeeded and the user confirmed each result, or after the user recorded that no other items exist. A workflow that declares no inputs has no other items, and the criterion MUST pass for it without a trial.

#### Scenario: Workflow without inputs

- **WHEN** a workflow that declares no inputs is checked and no trial result was rejected
- **THEN** the criterion passes and the report says that there is nothing to try

#### Scenario: Trial run rejected

- **WHEN** a trial run for another month succeeds and the user answers that it is not the right result
- **THEN** the criterion stays failed and the report names that run

### Requirement: AI cost is recorded and capped

The product MUST record AI cost per workflow and per repair, MUST limit self-test and repair attempts per workflow, and MUST enforce a monthly AI cap per account. Reaching a limit MUST stop AI work for that workflow or month and say so plainly.

#### Scenario: Cost recorded

- **WHEN** any AI call is made for a workflow
- **THEN** its cost is recorded against that workflow

#### Scenario: Monthly cap reached

- **WHEN** the monthly cap is reached
- **THEN** drafting and repair are refused for that account until the next month, with a message that says so

### Requirement: Drafting runs through a route the user chooses

The user MUST be able to draft a workflow from a recording by copy and paste with any chat, or with their own API key for a supported provider, without a paired account. Every route MUST produce a document that is validated and stored as an unapproved draft version.

#### Scenario: Copy and paste on an unpaired device

- **WHEN** an unpaired user copies the drafting text into a chat and pastes back a valid workflow
- **THEN** a draft version exists and the approval screen is shown for it

### Requirement: The product asks the standing questions

The two standing questions MUST be asked by the product before drafting and stored in the workflow's standing answers. Questions from the model MUST be limited to three per turn.

#### Scenario: Model asks five questions

- **WHEN** a model answer contains five questions
- **THEN** the panel shows the first three, and the next turn tells the model that only three are allowed

### Requirement: Drafting attempts are limited

A drafting session MUST stop after three self-test attempts, and a workflow MUST be limited to ten attempts per rolling day. At a limit the last draft MUST be kept and shown with its failure report.

#### Scenario: Third failed attempt

- **WHEN** the third revised draft in a session fails the self-test
- **THEN** no further request is sent and the panel shows the draft with the failing step and check

### Requirement: Invalid answers never become versions

An answer that does not validate MUST NOT be stored as a version; its validation errors MUST be sent back to the model as the next turn, counting as an attempt.

#### Scenario: Answer with a write step

- **WHEN** the model answers with a `click` step whose effect is `write`
- **THEN** no version is stored and the next turn names the step and the rule

### Requirement: Hosted drafting needs the hosted-AI entitlement

The hosted route MUST be offered in the route picker to every user, and MUST send a request only for a paired account with the hosted-AI entitlement. Without it the panel MUST show the upgrade path when the route is chosen.

#### Scenario: Free account picks hosted

- **WHEN** a paired free-plan user chooses the hosted route
- **THEN** no request is sent and the panel links to the upgrade page

#### Scenario: Solo account drafts

- **WHEN** a Solo user drafts on the hosted route
- **THEN** the answer is parsed, validated and stored as an unapproved draft version as on the other routes

### Requirement: Hosted AI caps are enforced on the server

The server MUST refuse a hosted request that would exceed the account's monthly AI cost cap or the workflow's daily attempt cap, whatever the device reports. The panel MUST state which cap was reached and when it resets, and MUST offer the other routes.

#### Scenario: Monthly cap reached

- **WHEN** an account's month-to-date hosted AI cost has reached its cap
- **THEN** the request is refused with the month scope and reset time, and the panel offers the own-key and copy-and-paste routes

#### Scenario: Modified client floods one workflow

- **WHEN** a client sends an eleventh hosted request for one workflow within a rolling day
- **THEN** the server refuses it with the workflow scope

### Requirement: Hosted AI cost is attributed

Every hosted AI call MUST record the account, the workflow, the purpose (draft or repair), the model, the token counts and the cost, and MUST NOT record any prompt or answer text.

#### Scenario: Repair call recorded

- **WHEN** a hosted repair request completes
- **THEN** one usage row exists with purpose repair and the workflow's id, and no text column exists to hold content

### Requirement: A chat connector can draft from a shared recording

A paired user MUST be able to share a masked recording and have a chat app connected to their account draft from it. The connector MUST offer only listing and reading the account's shared recordings, reading the drafting guide, and submitting a draft.

#### Scenario: Draft submitted from Claude

- **WHEN** a connected chat submits a valid workflow for a shared recording
- **THEN** the user's device imports it as an unapproved draft version and shows the approval screen

#### Scenario: Chat tries to schedule

- **WHEN** a connected chat lists the connector's tools
- **THEN** no tool can approve, schedule, run, or read run results

### Requirement: The connector returns validation errors to the chat

A submitted draft that fails schema validation MUST NOT be stored, and its named errors MUST be returned to the chat so it can submit a corrected document.

#### Scenario: Missing expected result

- **WHEN** a submitted draft has a click step without an expected result
- **THEN** the tool answer names that step and error, and no draft is stored

### Requirement: Connector tools declare whether they change anything

Each connector tool MUST declare whether it is read-only. Listing and reading shared recordings and reading the drafting guide MUST be declared read-only, and submitting a draft MUST NOT be.

#### Scenario: Tool list read by a chat app

- **WHEN** a connected chat app lists the connector's tools
- **THEN** three tools are marked read-only and submit_draft is not

#### Scenario: Draft from ChatGPT

- **WHEN** a ChatGPT workspace member's chat submits a valid workflow for a shared recording
- **THEN** the member's device imports it as an unapproved draft version, as for Claude
