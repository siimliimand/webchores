# Spec Delta

## ADDED Requirements

### Requirement: A repair starts with one click

When a run waits because the page changed, the panel MUST say in plain words which step no longer works and offer "Fix it". Choosing it MUST start the repair without asking for an AI, a key or notes. The proposed fix MUST be shown as one question with "Yes" and "No", and "No" MUST let the user write, point or both.

#### Scenario: Button was renamed

- **WHEN** the site renamed "Search" to "Find" and the user chooses "Fix it"
- **THEN** the panel asks "The button is now called “Find”. Shall I use it?"

#### Scenario: Fix is wrong

- **WHEN** the user answers "No" and points at another button
- **THEN** the next proposed fix uses that button

#### Scenario: AI cannot fix it

- **WHEN** the AI finds no fix
- **THEN** the panel asks the user to show the step, and the run keeps waiting
