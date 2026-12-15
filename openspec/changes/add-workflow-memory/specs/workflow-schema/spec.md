# Spec Delta

## ADDED Requirements

### Requirement: An input may be remembered

A `fetch` workflow's input MAY declare `remember` with exactly one way to get its next value: `add`, a whole number other than 0, or `from`, a variable set by an `extract` or `transform` step. The input MUST have a fixed default. `add` MUST be used only with a `number` input.

#### Scenario: No starting value

- **WHEN** a remembered input has no default
- **THEN** validation fails and names the input

#### Scenario: Unknown variable

- **WHEN** `remember.from` names a variable that no step sets
- **THEN** validation fails and names the input

#### Scenario: Adding to a text input

- **WHEN** a `text` input declares `remember` with `add`
- **THEN** validation fails and names the input

### Requirement: A remembered input replaces the key and catches up once

A workflow with a remembered input MUST NOT declare an `idempotencyKey` or `catchUp: each`, and its effective catch-up policy MUST be `latest` even when another input has a time-relative default.

#### Scenario: Computer off for three days

- **WHEN** a daily workflow with a remembered page misses three due times inside its late-run window
- **THEN** one run starts and the page moves forward once

#### Scenario: Catch-up each is refused

- **WHEN** a workflow with a remembered input declares `catchUp: each`
- **THEN** validation fails and names the trigger

### Requirement: A collect step declares its rows and file

A `collect` step MUST have exactly one row source: `source`, a list or table read by an earlier `extract`, or `values`, named columns filled from placeholders. It MUST declare `saveAs`. Its `key` MUST name declared columns, or with a table source without `columns`, its headers. Only `fetch` workflows MAY contain it.

#### Scenario: Two row sources

- **WHEN** a `collect` step declares both `source` and `values`
- **THEN** validation fails and names the step

#### Scenario: Unknown key column

- **WHEN** a step with the columns "Name" and "Price" has the key "Link"
- **THEN** validation fails and names the step

#### Scenario: Collect in a Watch workflow

- **WHEN** a `watch` document contains a `collect` step
- **THEN** validation fails and names the step

### Requirement: Columns are read inside each row

For a `source`, `columns` MAY name the columns to keep. Each column MUST be read from a table header or from locators that apply inside one row, and MAY take the element's text or its link address. A list source MUST declare `columns`.

#### Scenario: Product cards

- **WHEN** a list of product cards declares "Name" as text and "Link" as a link address
- **THEN** each card gives one row with its own name and link

### Requirement: The file path stays inside Downloads

`saveAs` of a `collect` step MUST be a relative path that ends in `.csv` and has no `..` part. In `append` mode it MUST NOT contain a placeholder, and two `collect` steps MUST NOT name the same file.

#### Scenario: Path outside Downloads

- **WHEN** `saveAs` is `../products.csv` or `/home/me/products.csv`
- **THEN** validation fails and names the step

#### Scenario: Subfolder

- **WHEN** `saveAs` is `WebChores/products.csv`
- **THEN** the document validates

## MODIFIED Requirements

### Requirement: The step vocabulary is fixed

Schema version 1 MUST accept exactly these step types: `navigate`, `click`, `type`, `select`, `check`, `wait_for`, `extract`, `transform`, `assert`, `branch`, `loop`, `download`, `save_page`, `compare`, `collect`, `output`, `ask_human`. It MUST reject every other type, including the later-phase `upload`, `call_server` and `decide`. It MUST NOT allow a script step, an expression language beyond comparing named values, or a `transform` that calls functions not bundled with the extension.

#### Scenario: Unknown step type rejected

- **WHEN** a workflow document contains a step type outside the fixed vocabulary
- **THEN** validation fails and names the unknown step type
