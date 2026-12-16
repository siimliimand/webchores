# Spec Delta

## ADDED Requirements

### Requirement: A value can be found by its caption

A target MAY name the value that stands next to a caption, given as the caption's exact visible text. This locator MUST rank with label text: after role and accessible name, before attributes. A caption MUST NOT be empty.

#### Scenario: Order is checked

- **WHEN** a target lists a CSS path before a caption locator
- **THEN** validation fails and names the step

### Requirement: A read value may be optional

An `extract` step MAY declare that its value can be missing. Without this declaration a missing value MUST keep failing the step as before.

#### Scenario: Old documents

- **WHEN** a document written before this change is validated
- **THEN** it validates and each of its reads is still required

### Requirement: A comparison may ignore case

A `branch` step MAY declare that its comparison ignores upper and lower case. This MUST be accepted only with `==`, `!=` and `contains`.

#### Scenario: Ignoring case on a number comparison

- **WHEN** a branch with the operator `>` declares that case is ignored
- **THEN** validation fails and names the step

### Requirement: A row may hold the page's address

The `values` of a `collect` step MAY use the placeholder `{{page_url}}`, the address of the open page. It MUST NOT be accepted anywhere else, and no input or variable MAY have that name.

#### Scenario: Used in an address

- **WHEN** a `navigate` step's address contains `{{page_url}}`
- **THEN** validation fails and names the step

#### Scenario: Name already taken

- **WHEN** a workflow declares an input called `page_url`
- **THEN** validation fails and names the input

### Requirement: A repeat may declare result pages

A `loop` over a page list MAY declare how the next result page is reached, either by a next link or by the next number in a pager, and MUST then declare the most pages it opens, from 2 to 100. `maxIterations` MUST then count items per page. A loop without a page list MUST NOT declare result pages.

#### Scenario: No page limit

- **WHEN** a loop declares result pages without the most pages
- **THEN** validation fails and names the step

#### Scenario: Loop over a variable

- **WHEN** a loop with `over` declares result pages
- **THEN** validation fails and names the step

### Requirement: The return to the list follows the current page

In a repeat over several result pages, the step that returns to the list MUST be able to name the address of the result page the run is on. Validation MUST reject a repeat with result pages whose body returns to a fixed address.

#### Scenario: Fixed address

- **WHEN** a repeat with result pages ends its body by opening the first page's address
- **THEN** validation fails and names the step

### Requirement: The plain-language view explains conditions and limits

The plain-language view MUST state a condition with its caption and text, what happens to items that do not match, where rows are saved, and the most items and result pages one run opens.

#### Scenario: Approval of a filtered repeat

- **WHEN** the user opens the approval screen of a workflow that saves ads whose "Töö tüüp" contains "osaline" from up to 100 pages
- **THEN** the screen says so in one sentence per step, including that other ads are skipped
