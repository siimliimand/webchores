# Spec Delta

## ADDED Requirements

### Requirement: The next result page counts only once it is there

After clicking the control for the next result page, the run MUST wait until the tab shows another address, within the step's time limit. Only then MUST it compare the address with the pages already done. When the address did not change within the limit, the repeat MUST end with a warning that the next page did not open.

#### Scenario: Pager link to a new address

- **WHEN** the run clicks "2" and the site needs 1.5 seconds to load `…&start=30`
- **THEN** the run waits for it and goes on with the first item of page 2

#### Scenario: Pager that does nothing

- **WHEN** the run clicks "2" and the address does not change within the limit
- **THEN** the repeat ends and the log says that the next page did not open

### Requirement: Repeats pause between items and pages

A repeat MUST pause after each item before the next one opens, and before it opens the next result page. A repeat without its own pause MUST pause 2 to 6 seconds between items and 5 to 15 seconds between pages. For a range, each pause MUST be a new random length within it. No pause MUST come before the first item or after the last.

#### Scenario: Default pause

- **WHEN** a repeat without a declared pause does 10 items
- **THEN** there are 9 pauses between items, each between 2 and 6 seconds, not all of the same length

#### Scenario: Fixed pause

- **WHEN** a repeat declares exactly 30 seconds between items
- **THEN** every pause between items lasts 30 seconds

### Requirement: Test runs keep pauses short

In a test run, a trial or a session's try of a repeat, no pause MUST be longer than 5 seconds. The run log MUST say how long the real run would pause.

#### Scenario: Trial with a pause of one day

- **WHEN** the user starts a trial of a repeat that pauses 1 day between items
- **THEN** the trial pauses at most 5 seconds and its log says "a real run pauses 1 day here"

### Requirement: Nested repeats run level by level

For each item of an outer repeat the run MUST do the whole inner repeat, with its result pages, before it goes on with the rest of the outer item. Every level MUST keep its own item, page, visited pages and failure counts. An item set aside on an inner level MUST NOT set aside the outer item.

#### Scenario: Two ads with three files each

- **WHEN** a repeat over two ads holds a repeat over the three files of each ad
- **THEN** the run opens ad 1, its files 1 to 3, ad 2 and its files 1 to 3, in this order

#### Scenario: One file fails

- **WHEN** file 2 of ad 1 cannot be found
- **THEN** that file is set aside, files 1 and 3 are done, and the run goes on with ad 2

### Requirement: Nested repeats have one item limit per run

All levels together MUST open at most 10,000 items in a run. When the limit is reached the run MUST end `succeeded` with a warning that names the limit and how many items were done on each level.

#### Scenario: Too many items

- **WHEN** 100 ads with 150 files each would be more than 10,000 items
- **THEN** the run stops at 10,000 with a warning and keeps what it found

### Requirement: Values for a Google Sheet are handed over as they are read

When a saving step goes to a Google Sheet, every value it saves MUST be handed to the host as soon as the step that reads it has run, together with the item it belongs to. This MUST also hold for values read after the saving step. A value that is not read for an item MUST leave its cell untouched.

#### Scenario: Price read after the saving step

- **WHEN** the saving step names "title" and "price" and "price" is read by a later step of the item
- **THEN** "title" is handed over first and "price" when it is read, both for the same item

#### Scenario: Value not found

- **WHEN** an optional value is missing for an item
- **THEN** its cell in that item's row stays as it was
