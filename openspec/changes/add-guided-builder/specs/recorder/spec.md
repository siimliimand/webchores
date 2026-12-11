## ADDED Requirements

### Requirement: Pick mode selects without acting

In pick mode, a click, a press or a key on the page MUST select the element under the pointer and MUST NOT reach the page. The user MUST be able to widen the selection to the parent and narrow it back with the keyboard or wheel. Esc and the panel's stop button MUST end pick mode at once.

#### Scenario: Pointing at Delete

- **WHEN** the user in pick mode clicks a "Delete" button
- **THEN** the button is selected, the page receives no click, and nothing is deleted

#### Scenario: Widen to the row

- **WHEN** the user selects a cell's text and presses Arrow Up twice
- **THEN** the selection is the cell's table row

### Requirement: Elements are highlighted in the extension's own layer

Highlights MUST be drawn in an overlay the extension owns that never changes the page's own elements or layout. It MUST show three distinct states: the pick-mode hover with role and name, the AI's proposed target with its step label, and several matches numbered with their count.

#### Scenario: Hover label

- **WHEN** the user in pick mode hovers a button named "Reports"
- **THEN** the button is outlined in the hover state with the label "button Reports"

#### Scenario: Page layout unchanged

- **WHEN** a target is highlighted on a page
- **THEN** the computed style and position of every page element are the same as before

### Requirement: Single actions can be shown during a session

During a guided session the user MUST be able to do one step by hand, captured as a recording action with its locator candidates, accessibility context, data-sent flag and masked values, and given to the model as the next turn.

#### Scenario: Date picker shown by hand

- **WHEN** the user chooses "let me show you" and picks a date in a custom date picker
- **THEN** one captured action with masked value reaches the model as the next turn

## MODIFIED Requirements

### Requirement: A recording becomes a draft version on the device

A recording MUST be able to become a draft workflow version without leaving the device and without AI from the inspect view, which is for developers and hand-built pilot workflows. The inspect view MUST show the recording's steps, locator candidates, page structure and notes. New users MUST be led to the guided session instead.

#### Scenario: Draft created from a recording

- **WHEN** a pilot operator opens a recording in the inspect view and chooses to create a workflow
- **THEN** a draft version exists whose steps come from the recording

#### Scenario: Inspect view shows the capture

- **WHEN** a developer or pilot opens a recording in the inspect view
- **THEN** its steps, locator candidates, page structure and notes are visible and can be turned into a workflow version

#### Scenario: New workflow from the panel

- **WHEN** a user chooses to create a new workflow from the side panel
- **THEN** a guided session starts, and no stand-alone recording is offered
