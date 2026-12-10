# Workflow Schema Specification

## Purpose

Define the versioned JSON document format that describes a browser workflow. The schema is the shared contract between the recorder, the interpreter, the backend agent and storage. Users never read the JSON; the extension renders steps, checks and sites in plain language built from the document itself.
## Requirements
### Requirement: Workflows are versioned JSON documents validated against a shared schema

Every workflow MUST be a JSON document that declares its schema version, and the extension MUST validate it against the shared JSON Schema before running it. A document that fails validation MUST NOT run.

#### Scenario: Invalid workflow rejected

- **WHEN** a workflow document fails validation against the shared JSON Schema
- **THEN** the extension refuses to run it and reports the validation errors to the user

#### Scenario: Newer schema version rejected

- **WHEN** a workflow declares a schema version the extension does not support
- **THEN** the extension refuses to run it and tells the user to update the extension

### Requirement: Every acting step declares its effect

Each acting step (click, type, select, check, download, upload) MUST declare its effect as `read` or `write`. A step is treated as `write` unless the recording and the user both establish it is read-only. The version 1 interpreter MUST refuse to run any workflow that contains a write step or that sets `permissions.writes` to true, and MUST name the offending step.

#### Scenario: Write step refused in version 1

- **WHEN** a workflow contains a step with `effect: write`, or omits the effect on an acting step
- **THEN** the interpreter refuses to run the workflow and names the offending step

#### Scenario: Version adds a write step later

- **WHEN** a workflow's new version introduces a write step
- **THEN** the interpreter refuses to run that workflow until the write step is removed

### Requirement: Locators are an ordered fallback list

Each step target MUST carry an ordered list of locators: role and accessible name first, then label text, then stable attributes, then nearby text, with CSS path and position last. A structural locator MUST never precede a semantic one, and validation MUST reject a target that breaks this order.

#### Scenario: Structural locator listed first is rejected

- **WHEN** a step target lists a CSS path or positional locator before a role, label or attribute locator
- **THEN** validation fails and names the step

### Requirement: Workflows contain no secrets

A workflow document MUST NOT contain passwords, cookies, session tokens, 2FA secrets or any other credential. Values that change between runs MUST be declared as typed inputs with a source or default.

#### Scenario: Values are placeholders

- **WHEN** a workflow is saved from a recording
- **THEN** field values appear only as named inputs or placeholders, never as captured secrets

### Requirement: The step vocabulary is fixed

Schema version 1 MUST accept exactly these step types: `navigate`, `click`, `type`, `select`, `check`, `wait_for`, `extract`, `transform`, `assert`, `branch`, `loop`, `download`, `save_page`, `compare`, `output`, `ask_human`. It MUST reject every other type, including the later-phase `upload`, `call_server` and `decide`. It MUST NOT allow a script step, an expression language beyond comparing named values, or a `transform` that calls functions not bundled with the extension.

#### Scenario: Unknown step type rejected

- **WHEN** a workflow document contains a step type outside the fixed vocabulary
- **THEN** validation fails and names the unknown step type

### Requirement: Versions are saved, restorable and diffable

Every workflow version MUST be saved with its version number, any earlier version MUST be restorable, and the extension MUST be able to show what changed between two versions.

#### Scenario: Restore an earlier version

- **WHEN** the user picks an earlier version of a workflow
- **THEN** the extension restores it as the current version and records the change in the audit log

### Requirement: Each workflow declares the sites it may visit

A workflow MUST list the domains it may open. A proposed version that adds a domain MUST NOT run or be scheduled until the user approves the new site on the device.

#### Scenario: New site requires approval

- **WHEN** a new version adds a domain to the site list
- **THEN** the version stays a draft and cannot be scheduled or run until the user approves it on the device

### Requirement: The idempotency key prevents duplicate work

A workflow MAY declare an idempotency key computed from its inputs (for example `statement:{{month}}`). Before a run starts, the extension MUST check the key against runs that succeeded on the device and end a run whose key already succeeded as `skipped-duplicate`. A failed, missed or stopped run MUST NOT block a later run with the same key.

#### Scenario: Same month fetched once

- **WHEN** a scheduled run starts for an input whose idempotency key matches a run that already succeeded
- **THEN** the extension skips the run and records it as `skipped-duplicate`

#### Scenario: Failed run can be repeated

- **WHEN** a run starts whose idempotency key matches only a failed earlier run
- **THEN** the run executes normally

### Requirement: The plain-language view is built from the document

The extension MUST build the user-facing step list, the summary and the approval screen from the workflow document itself. Users MUST NOT need to read JSON to understand what a workflow does.

#### Scenario: Steps shown in plain language

- **WHEN** the user opens a workflow
- **THEN** the extension shows each step as a plain-language sentence together with the checks that will be applied

### Requirement: Recordings use the schema's vocabulary

A recording MUST be a document defined in the shared schema package, using the same step types and locator forms as workflow schema version 1 plus capture metadata. The interpreter MUST consume a recording's steps without a conversion step between formats.

#### Scenario: Recording validates

- **WHEN** a recording is captured
- **THEN** it validates against the recording schema from the shared package before it can be replayed

### Requirement: Catch-up policy is declared or derived

A workflow trigger MAY declare `catchUp` as `each` or `latest`. When it is absent, the shared schema package MUST derive it: `each` if any input has a time-relative default, otherwise `latest`. An input with a fixed value MUST NOT make the policy `each`, even when the idempotency key references it. The approval screen MUST state the effective policy in plain words.

#### Scenario: Monthly statement derives each

- **WHEN** a workflow with a `previous_month` input and no `catchUp` is validated
- **THEN** its effective catch-up policy is `each`

#### Scenario: Current report derives latest

- **WHEN** a workflow with no time-relative inputs and no `catchUp` is validated
- **THEN** its effective catch-up policy is `latest`

#### Scenario: Fixed-value input in the key derives latest

- **WHEN** a workflow's only input is an account number with a fixed value, its idempotency key references it, and it declares no `catchUp`
- **THEN** its effective catch-up policy is `latest`

#### Scenario: Explicit value wins

- **WHEN** a workflow declares `catchUp: each` and has no time-relative inputs
- **THEN** its effective policy is `each`

### Requirement: Standing answers are declared in the document

A workflow MAY declare `cases` with `item` naming one `download`, `extract` or `click` step, `nothingFound` as `succeed_empty`, `stop` or `ask`, and `several` as `stop` or `ask`. Validation MUST reject a `cases.item` that names a missing step or another step type, and the plain-language view MUST state both answers.

#### Scenario: Item names a navigate step

- **WHEN** `cases.item` names a `navigate` step
- **THEN** validation fails naming `cases.item`

#### Scenario: Answers shown before approval

- **WHEN** a workflow declares `nothingFound: succeed_empty` and `several: ask`
- **THEN** the approval screen says that a missing item ends the run without a file and that several matches pause to ask

### Requirement: Targets may declare a container scope

A step target MAY declare `within` with a container `role` and a `containsText` value that may use input placeholders. Validation MUST check that the placeholders name declared inputs, and the plain-language view MUST describe the scope.

#### Scenario: Scope rendered in plain words

- **WHEN** the user views a step scoped to the row containing `{{monthLabel}}`
- **THEN** the step reads as acting "in the row that contains" the month label

### Requirement: Idempotency keys change with the due time

When a workflow declares `idempotencyKey`, at least one of its placeholders MUST name an input with a time-relative default. Validation MUST reject any other key with an error naming the key.

#### Scenario: Key without a time-relative input

- **WHEN** a workflow declares `idempotencyKey: "report:{{account}}"` and `account` has a fixed value
- **THEN** validation fails and names the idempotency key

#### Scenario: Month key accepted

- **WHEN** a workflow declares `idempotencyKey: "statement:{{month}}"` and `month` defaults to `previous_month`
- **THEN** the key passes validation

### Requirement: The early sign-in check can be switched off

A workflow trigger MAY declare `earlyCheck: false`. When it is absent the early check is on, and the approval screen MUST say whether it is on.

#### Scenario: Early check off

- **WHEN** a workflow declares `trigger.earlyCheck: false`
- **THEN** no early check is made for it, and the approval screen says so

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

The side panel MUST list every stored version of a workflow with its note and approval date, let the user compare any two, and restore an earlier version. Restoring a version never approved on this device MUST open its approval screen instead. When the workflow is scheduled, restoring MUST re-point its schedule at the restored version — the occurrence and early-check alarms re-arm against the restored version's trigger from the restore moment, and the backend schedule registration is re-pushed; a schedule the system paused stays paused.

#### Scenario: Restore approved version

- **WHEN** the user restores version 2, which was approved on this device, while version 3 is current
- **THEN** version 2 becomes current and the change log records the restore

#### Scenario: Restore a scheduled workflow's version

- **WHEN** a scheduled workflow's version 2 is restored while version 3, carrying a different trigger, is current and scheduled
- **THEN** the schedule entry, the occurrence and early-check alarms and the backend registration all follow version 2 from the restore moment — no occurrence fires on version 3's timing

#### Scenario: Restore unapproved version

- **WHEN** the user restores a version that has no approval record on this device
- **THEN** the approval screen for that version opens and nothing is scheduled until it is approved

### Requirement: Watch workflows declare one comparison

A document with `kind: watch` MUST contain exactly one `compare` step whose `source` names a list or table filled by an earlier `extract` step, and whose `key` fields, if given, exist in that table. A `fetch` document MUST NOT contain a `compare` step.

#### Scenario: Compare reads a later extract

- **WHEN** a Watch document's `compare` step names a variable that an `extract` step fills after it
- **THEN** validation fails naming the `compare` step

#### Scenario: Compare in a Fetch workflow

- **WHEN** a `fetch` document contains a `compare` step
- **THEN** validation fails naming the step

### Requirement: Watch workflows need no idempotency key and catch up once

A Watch document MUST NOT declare an `idempotencyKey` or `catchUp: each`; its catch-up policy MUST be `latest`, and the time-relative key rule for Fetch workflows MUST NOT apply to it.

#### Scenario: Watch with catch-up each

- **WHEN** a Watch document declares `catchUp: each`
- **THEN** validation fails naming the trigger

#### Scenario: Valid Watch without a key

- **WHEN** a Watch document has a schedule, one `extract` of a table and a `compare` on it, and no idempotency key
- **THEN** the document validates and the plain-language view says what is watched

