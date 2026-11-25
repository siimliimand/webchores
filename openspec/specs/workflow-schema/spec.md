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

Each step target MUST carry an ordered list of locators: role and accessible name first, then label text, then stable attributes, then nearby text, with CSS path and position last. A structural locator MUST never precede a semantic one.

#### Scenario: Ordered fallback declared

- **WHEN** a workflow step declares its target
- **THEN** the locators appear in ranked order with accessible role and name before structural CSS or positional locators

### Requirement: Workflows contain no secrets

A workflow document MUST NOT contain passwords, cookies, session tokens, 2FA secrets or any other credential. Values that change between runs MUST be declared as typed inputs with a source or default.

#### Scenario: Values are placeholders

- **WHEN** a workflow is saved from a recording
- **THEN** field values appear only as named inputs or placeholders, never as captured secrets

### Requirement: The step vocabulary is fixed

The schema MUST define a fixed set of step types. It MUST NOT allow a custom script step, an expression language beyond comparing named values, or a `transform` step that calls anything other than functions bundled with the extension. Step types planned for later phases (`upload`, `call_server`, `decide`) MUST be rejected by schema version 1.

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

A workflow MAY declare an idempotency key computed from its inputs (for example `statement:{{month}}`). Before a run starts, the extension MUST check the key against completed runs on the device and skip a run whose key already completed.

#### Scenario: Same month fetched once

- **WHEN** a scheduled run starts for an input whose idempotency key matches an already completed run
- **THEN** the extension skips the run and records it as already done

### Requirement: The plain-language view is built from the document

The extension MUST build the user-facing step list, the summary and the approval screen from the workflow document itself. Users MUST NOT need to read JSON to understand what a workflow does.

#### Scenario: Steps shown in plain language

- **WHEN** the user opens a workflow
- **THEN** the extension shows each step as a plain-language sentence together with the checks that will be applied
