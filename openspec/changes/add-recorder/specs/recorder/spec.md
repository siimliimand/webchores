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
