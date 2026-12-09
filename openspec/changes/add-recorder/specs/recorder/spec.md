## ADDED Requirements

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

An action whose target or page wording indicates paying, transferring, ordering or confirming a purchase (for example "Pay", "Transfer", "Place order", "Confirm payment") MUST stay a `write` step. The effect question MUST NOT offer the read-only answer for it, and the recorder MUST tell the user that version 1 cannot repeat such an action.

#### Scenario: Pay button in a recording

- **WHEN** the user clicks a button named "Pay now" during a recording
- **THEN** the step is stored with effect `write`, the user cannot mark it read-only, and the draft is refused by the version 1 interpreter

### Requirement: Sign-in during a recording is not captured

When the user signs in during a recording, the recorder MUST suspend capture on the sign-in pages and MUST store no step and no value from them, username included. The draft created from the recording MUST start with a check for the signed-in page that raises a sign-in request when it fails.

#### Scenario: Portal signed the user out before recording

- **WHEN** the user starts recording, lands on the portal's sign-in page and signs in
- **THEN** the recording holds no step or value from the sign-in pages, and the draft's first check raises a sign-in request when the session is missing
