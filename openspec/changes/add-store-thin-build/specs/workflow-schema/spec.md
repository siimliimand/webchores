## ADDED Requirements

### Requirement: Workflows are portable files

The user MUST be able to export a workflow as a file and import such a file on any device. An imported workflow MUST arrive as a draft version and MUST NOT run until approved on that device. Import MUST be an explicit file pick: the build MUST NOT fetch workflow documents from a URL.

#### Scenario: Export and import round-trip

- **WHEN** a workflow is exported to a file and imported again
- **THEN** the document survives unchanged and arrives as a draft version

#### Scenario: Import requires approval

- **WHEN** a user imports a workflow file
- **THEN** validation runs first and the approval screen is shown before anything can run
