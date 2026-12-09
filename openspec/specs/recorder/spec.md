# Recorder Specification

## Purpose

Define what the recorder captures when a user shows the product a job: enough structure for the interpreter to replay it immediately, with values masked into placeholders on the device and nothing sensitive ever captured.

## Requirements

### Requirement: Recordings capture structure and intent

A recording MUST contain the user's actions, each target's locator list, nearby text, the page's accessibility structure, the URL, whether each action caused the page to send data, and the user's typed notes. Screenshots MUST be off by default; a single masked screenshot MAY be captured on request when a page's structure is ambiguous.

#### Scenario: Recording on a real item

- **WHEN** the user records a chore on a real item
- **THEN** the recording holds the actions, locators, page structure, data-sent flags and notes

#### Scenario: Screenshot only on request

- **WHEN** a recording is made with default settings
- **THEN** no screenshot is captured

### Requirement: Values are replaced by placeholders on the device

Before a recording or page snapshot leaves the device, field values MUST be replaced by typed placeholders, and the mapping from placeholder to value MUST stay on the device. The recorder MUST skip password fields entirely and never capture them.

#### Scenario: Masked before leaving

- **WHEN** a recording is sent for drafting
- **THEN** it contains placeholders and structure, not the user's actual field values

#### Scenario: Password field skipped

- **WHEN** the user types into a password field during recording
- **THEN** the action is not captured

### Requirement: Each action's effect is classified with the user

The recorder MUST note whether each action made the page send data. Any action beyond a plain page load MUST be confirmed with the user before the step can be treated as read-only. A step that sent data and whose effect question is unanswered MUST block draft creation and replay until the user answers.

#### Scenario: Search button confirmed read-only

- **WHEN** the recording shows a click that made the page send data
- **THEN** the user is asked whether it changes anything on the site or only shows results, and the answer is stored with the step

#### Scenario: Unanswered question blocks the draft

- **WHEN** the user creates a draft or starts a replay while a data-sent step has no answer
- **THEN** both are refused with a message naming the step and asking the user to answer first

### Requirement: A recording can be replayed immediately

A recording MUST be stored in a form the interpreter can consume directly, so that a just-recorded chore can be replayed without an intermediate conversion step.

#### Scenario: Immediate replay

- **WHEN** the user finishes recording
- **THEN** the captured steps can be replayed by the interpreter straight away

### Requirement: A recording becomes a draft version on the device

The user MUST be able to turn a recording into a draft workflow version without leaving the device and without AI. An inspect view MUST show the recording's steps, locator candidates, page structure and notes, so a workflow version can be finished by hand.

#### Scenario: Draft created from a recording

- **WHEN** the user finishes a recording and chooses to create a workflow
- **THEN** a draft version exists whose steps come from the recording

#### Scenario: Inspect view shows the capture

- **WHEN** a developer or pilot opens a recording in the inspect view
- **THEN** its steps, locator candidates, page structure and notes are visible and can be turned into a workflow version

### Requirement: Changing values can be marked as inputs during recording

While recording, the user MUST be able to mark a captured value as varying between runs. The recording MUST store it as a named typed input, with a placeholder in the step that used the value.

#### Scenario: Month marked as an input

- **WHEN** the user marks the picked month as changing
- **THEN** the step stores a placeholder for a named input and the recording declares the typed input

### Requirement: Money-moving actions cannot be confirmed as read-only

An action whose target or page wording indicates paying, transferring, ordering or confirming a purchase (for example "Pay", "Payment", "Transfer", "Send money", "Wire", "Place order", "Confirm payment") MUST stay a `write` step. The effect question MUST NOT offer the read-only answer for it, and the recorder MUST tell the user that version 1 cannot repeat such an action.

#### Scenario: Pay button in a recording

- **WHEN** the user clicks a button named "Pay now" during a recording
- **THEN** the step is stored with effect `write`, the user cannot mark it read-only, and the draft is refused by the version 1 interpreter

#### Scenario: Submit payment

- **WHEN** the user clicks a button named "Submit payment" during a recording
- **THEN** the step is stored with effect `write` and the draft is refused

### Requirement: Sign-in during a recording is not captured

When the user signs in during a recording, the recorder MUST suspend capture on the sign-in pages and MUST store no step and no value from them, username included. The draft created from the recording MUST start with a check for the signed-in page that raises a sign-in request when it fails.

#### Scenario: Portal signed the user out before recording

- **WHEN** the user starts recording, lands on the portal's sign-in page and signs in
- **THEN** the recording holds no step or value from the sign-in pages, and the draft's first check raises a sign-in request when the session is missing
