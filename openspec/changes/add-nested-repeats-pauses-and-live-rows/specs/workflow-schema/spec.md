# Spec Delta

## ADDED Requirements

### Requirement: A repeat may hold another repeat

A `loop` over a page list MAY hold another `loop` over a page list among the steps it repeats, up to three levels. The inner repeat and all of its steps MUST be wholly inside the outer repeat. Each level MAY declare its own result pages. Validation MUST reject a fourth level, an inner repeat that is only partly inside, and a repeat inside a condition's path inside another repeat.

#### Scenario: List inside an item page

- **WHEN** a repeat over ads holds a repeat over the files listed on each ad's page
- **THEN** validation passes

#### Scenario: Fourth level

- **WHEN** three repeats are nested and a fourth stands inside the third
- **THEN** validation fails and names the fourth repeat

#### Scenario: Inner repeat only partly inside

- **WHEN** the inner repeat's way back stands after the end of the outer repeat
- **THEN** validation fails and names both repeats

### Requirement: Each level returns to its own list

The step that ends an inner repeat's body MUST return to the inner list's current page through `{{<inner loop id>_page_url}}`. Values read for an outer item MUST stay readable in the inner repeat. Values of one inner item MUST NOT reach the next inner item.

#### Scenario: Outer value in an inner row

- **WHEN** the outer repeat reads the ad's title and the inner repeat saves one row per file
- **THEN** each row may hold the ad's title

#### Scenario: Inner way back to a fixed address

- **WHEN** an inner repeat with result pages ends its body by opening the address of its first page
- **THEN** validation fails and names the step

### Requirement: A repeat may declare its pauses

A `loop` over a page list MAY declare a pause between items and a pause between result pages. A pause MUST have a unit (seconds, minutes, hours, days, weeks or months) and an amount, or a lowest and a highest amount. A month MUST count as 30 days. A pause MUST NOT be longer than 365 days, and a range MUST NOT have a lowest amount above its highest.

#### Scenario: Range of seconds

- **WHEN** a loop declares a pause between items of 3 to 8 seconds
- **THEN** validation passes

#### Scenario: Two months between pages

- **WHEN** a loop declares a pause of 2 months between result pages
- **THEN** validation passes and the pause counts as 60 days

#### Scenario: Range upside down

- **WHEN** a pause declares a lowest amount of 10 and a highest of 5
- **THEN** validation fails and names the step

### Requirement: A saving step may allow overwriting columns

A `collect` step with a Google Sheet destination MAY name columns whose filled cells a run may overwrite. Every name MUST be one of the step's columns. A step without this list MUST NOT overwrite any filled cell.

#### Scenario: Price may be overwritten

- **WHEN** a step saves "url", "title" and "price" and allows overwriting "price"
- **THEN** validation passes

#### Scenario: Unknown column

- **WHEN** a step allows overwriting "seller", which it does not save
- **THEN** validation fails and names the step and the column

### Requirement: The plain-language view shows nesting, pauses and overwriting

The plain-language view and the approval MUST show each inner repeat inside its outer repeat, the pauses of every repeat with their unit, and the columns a saving step may overwrite. A repeat without its own pause MUST be shown with the default pause.

#### Scenario: Approval of a nested job

- **WHEN** the user approves a workflow with two nested repeats and a pause of 1 to 3 minutes between ads
- **THEN** the approval shows both lists, one inside the other, and "pause 1–3 minutes between items"
