## ADDED Requirements

### Requirement: Standing answers are declared in the document

A workflow MAY declare `cases` with `item` naming one `download`, `extract` or `click` step, `nothingFound` as `succeed_empty`, `stop` or `ask`, and `several` as `stop` or `ask`. Validation MUST reject a `cases.item` that names a missing step or another step type, and the plain-language view MUST state both answers.

#### Scenario: Item names a navigate step

- **WHEN** `cases.item` names a `navigate` step
- **THEN** validation fails naming `cases.item`

#### Scenario: Answers shown before approval

- **WHEN** a workflow declares `nothingFound: succeed_empty` and `several: ask`
- **THEN** the approval screen says that a missing item ends the run without a file and that several matches pause to ask
