# Spec Delta

## ADDED Requirements

### Requirement: A target can be inside the current item

A step's target MUST be able to name the repeat whose current item it is inside, so that its locators count only within that item. This MUST be accepted only for a step that the named repeat does, only for a repeat over a list on the page, and not together with a container scope or a numbered-item locator.

#### Scenario: Price of the current row

- **WHEN** a step repeated over a list of products has a target inside the current item
- **THEN** the workflow is valid

#### Scenario: Step outside the repeat

- **WHEN** a step that is not repeated names that repeat's current item
- **THEN** validation fails and names the step

#### Scenario: Shown for approval

- **WHEN** a workflow with such a step is shown for approval
- **THEN** the text says that the value is read in each item of the list
