## ADDED Requirements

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
