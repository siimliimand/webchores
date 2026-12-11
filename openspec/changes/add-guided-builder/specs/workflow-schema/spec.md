## ADDED Requirements

### Requirement: A version records how it was built

A workflow version MAY declare `buildMode` as `guided`, `recorded` or `imported`. Versions drafted from a guided session MUST declare `guided`, and validation MUST reject any other value.

#### Scenario: Guided draft

- **WHEN** a guided session produces a draft version
- **THEN** the version declares `buildMode: guided`

#### Scenario: Unknown build mode

- **WHEN** a document declares `buildMode: chat`
- **THEN** validation fails and names the field
