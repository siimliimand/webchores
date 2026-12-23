# Spec Delta

## ADDED Requirements

### Requirement: Items done are remembered with a successful run

For a loop that skips items done before, the items MUST be added to the device's memory only when the run ends succeeded, and a test run MUST NOT change the memory.

#### Scenario: Run fails half way

- **WHEN** a run fails after 10 items
- **THEN** the next run does those items again

### Requirement: Opening an address does the work of the click

When a click step opens an address, the run MUST load it in its own tab and check the step's expected result there. An element without an address MUST fail the step.

#### Scenario: Row that only opens a preview

- **WHEN** the step opens the address of a row that shows a preview on click
- **THEN** the item's own page is loaded
