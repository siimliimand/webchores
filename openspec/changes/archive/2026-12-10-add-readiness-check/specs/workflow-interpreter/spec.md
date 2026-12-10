## ADDED Requirements

### Requirement: The item step follows the standing answers

When the step named by `cases.item`, or its container scope, finds nothing, the interpreter MUST apply `nothingFound`; when it finds several elements, it MUST apply `several`. `succeed_empty` MUST end the run `succeeded` with a nothing-found note, no file and no idempotency record. Other steps MUST keep their failure behaviour.

#### Scenario: Month not listed yet

- **WHEN** the item step's row scope finds no row for the requested month and `nothingFound` is `succeed_empty`
- **THEN** the run succeeds with "Nothing to fetch this time", saves no file, and a later run for that month can still fetch it

#### Scenario: Several matches, ask

- **WHEN** the item step matches three links and `several` is `ask`
- **THEN** the run pauses as `ask-human` with a question naming three matches

#### Scenario: Other step unaffected

- **WHEN** a step that is not the item step finds nothing and `nothingFound` is `succeed_empty`
- **THEN** the step fails as before
