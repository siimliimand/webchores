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

The recorder MUST note whether each action made the page send data. Any action beyond a plain page load MUST be confirmed with the user before the step can be treated as read-only.

#### Scenario: Search button confirmed read-only

- **WHEN** the recording shows a click that made the page send data
- **THEN** the user is asked whether it changes anything on the site or only shows results, and the answer is stored with the step

### Requirement: A recording can be replayed immediately

A recording MUST be stored in a form the interpreter can consume directly, so that a just-recorded chore can be replayed without an intermediate conversion step.

#### Scenario: Immediate replay

- **WHEN** the user finishes recording
- **THEN** the captured steps can be replayed by the interpreter straight away
