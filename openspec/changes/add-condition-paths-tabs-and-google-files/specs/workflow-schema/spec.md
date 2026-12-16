# Spec Delta

## ADDED Requirements

### Requirement: A condition may hold several comparisons

A `branch` MUST accept up to ten comparisons joined by either "all" or "any". A document that mixes both in one branch MUST be refused. A branch without further comparisons MUST mean the same as before.

#### Scenario: Both joins

- **WHEN** a branch declares "all" and "any"
- **THEN** validation fails and names the step

#### Scenario: Older document

- **WHEN** a workflow made before this change is validated and run
- **THEN** it is accepted and its branches decide as before

### Requirement: A comparison may be a number comparison

A comparison MUST be able to declare that both sides are numbers, together with the page's decimal sign. Number comparison MUST be refused for "contains" and "does not contain", and when a fixed right side is not a number.

#### Scenario: Not a number

- **WHEN** a branch compares a price as a number with "cheap"
- **THEN** validation fails and names the step

### Requirement: A condition may have two paths

A `branch` MUST be able to list the steps of its two paths. The paths MUST directly follow the branch, share no step and hold no step twice. After the last step of either path the run goes on behind both. A jump into or out of a path, and a branch with paths inside a path, MUST be refused.

#### Scenario: Step in both paths

- **WHEN** one step id is listed in both paths
- **THEN** validation fails and names the step

#### Scenario: Paths inside a repeat

- **WHEN** a branch in a repeat lists steps that are not part of that repeat
- **THEN** validation fails and names the branch

### Requirement: Values from one path are optional afterwards

A value that only one path reads MUST be usable after the paths only where an empty text is allowed: in a saved row or a comparison. Any other use after the paths MUST be refused.

#### Scenario: Address from one path

- **WHEN** only the first path reads `link` and a later step opens `{{link}}`
- **THEN** validation fails and names the step and the value

### Requirement: A workflow may use named tabs

A `tab` step MUST name a tab and may give an address. With an address it opens the tab, or loads the address when the tab is open; without one it goes to a tab opened earlier. The first tab MUST be called `main`. At most five tabs are allowed. Addresses MUST stay within the workflow's sites.

#### Scenario: Tab that was never opened

- **WHEN** a step goes to the tab "Prices" and no earlier step on every way there opened it
- **THEN** validation fails and names the tab

#### Scenario: Repeat ends in another tab

- **WHEN** the steps of a repeat or of a path end in another tab than they began in
- **THEN** validation fails and names the repeat or the branch

### Requirement: Collected rows may go to a Google file

A `collect` step in `append` mode MUST be able to declare a Google Sheet or a Google Doc as its destination. The document MUST NOT contain the file's address, id or name. For a Doc the step MUST be able to declare how a line is made from the row's values.

#### Scenario: New file for each run

- **WHEN** a `collect` step with a Google destination uses the mode for one file per run
- **THEN** validation fails and names the step

#### Scenario: File id in the document

- **WHEN** a document carries a Google file id in its `collect` step
- **THEN** validation fails

### Requirement: The plain-language view shows paths, tabs and additions

The plain-language view and the version diff MUST state every comparison and how they are joined, the steps of each path under its own heading, the tab in which steps run, and that rows are added to a Google file. The addition MUST be named separately from the steps that only read.

#### Scenario: Approval of a Google destination

- **WHEN** a new version sends rows to a Google Sheet instead of a CSV file
- **THEN** approval leads with that change and says that rows are only added at the end

## MODIFIED Requirements

### Requirement: The step vocabulary is fixed

Schema version 1 MUST accept exactly these step types: `navigate`, `click`, `type`, `select`, `check`, `wait_for`, `extract`, `transform`, `assert`, `branch`, `loop`, `download`, `save_page`, `compare`, `collect`, `tab`, `output`, `ask_human`. It MUST reject every other type, including the later-phase `upload`, `call_server` and `decide`. It MUST NOT allow a script step, an expression language beyond comparing named values, or a `transform` that calls functions not bundled with the extension.

#### Scenario: Unknown step type rejected

- **WHEN** a workflow document contains a step type outside the fixed vocabulary
- **THEN** validation fails and names the unknown step type
