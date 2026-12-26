# Spec Delta

## ADDED Requirements

### Requirement: Items done are remembered with a successful run

For a loop that skips items done before, the items MUST be added to the device's memory only when the run ends succeeded, and a test run MUST NOT change the memory.

#### Scenario: Run fails half way

- **WHEN** a run fails after 10 items
- **THEN** the next run does those items again

### Requirement: An item that leads off the sites is skipped

When an item's address redirects to a site the workflow does not list, the run MUST skip that item and go on, also in a test run, and MUST NOT report the test failed for it.

#### Scenario: Advert in the list

- **WHEN** the third item of a test run redirects to an advertiser
- **THEN** the other items are done and the test run does not fail

### Requirement: A list bullet is no caption of the next

In a list of three or more entries, one entry MUST NOT be read as the caption of the next.

#### Scenario: Bullets in a description

- **WHEN** a description lists requirements as bullets
- **THEN** no bullet is offered as the label of another

### Requirement: Opening an address does the work of the click

When a click step opens an address, the run MUST load it in its own tab and check the step's expected result there. An element without an address MUST fail the step.

#### Scenario: Row that only opens a preview

- **WHEN** the step opens the address of a row that shows a preview on click
- **THEN** the item's own page is loaded
