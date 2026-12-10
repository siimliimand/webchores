## ADDED Requirements

### Requirement: The readiness gate applies to taught workflows

Scheduling MUST be offered only when readiness passes for workflows whose first version came from a recording or a drafting route. For imported files and the bundled sample, the readiness report MUST be shown but MUST NOT block scheduling.

#### Scenario: Recorded workflow not ready

- **WHEN** a workflow drafted from a recording has no self-test result
- **THEN** the side panel shows the readiness report and no schedule option

#### Scenario: Imported workflow

- **WHEN** a hand-authored file is imported, approved and has no self-test result
- **THEN** the schedule option is offered and the report shows the missing criterion

### Requirement: The self-test compares the replay with the recording

The self-test MUST replay the draft with the recorded input values and compare each step with the recording: a page on the same host and path, every expected result met, a file of the recorded type and 0.5 to 2 times its size, and equal extracted values. The report MUST name the first step and check that differ.

#### Scenario: Wrong file type

- **WHEN** the replay downloads an HTML error page where the recording downloaded a PDF
- **THEN** the self-test fails naming the download step and the file-type check

### Requirement: Readiness evidence belongs to one version

Self-test results, trial confirmations and effect confirmations MUST be stored for one workflow version, and a new version MUST start with no evidence.

#### Scenario: New version after readiness

- **WHEN** a ready workflow gets a new draft version that changes one locator
- **THEN** the new version's report shows the self-test and both trial items as missing

### Requirement: Trial items are confirmed by the user

The "two more items pass" criterion MUST pass only after two on-demand runs with input values different from the recording succeeded and the user confirmed each result, or after the user recorded that no other items exist.

#### Scenario: Trial run rejected

- **WHEN** a trial run for another month succeeds and the user answers that it is not the right result
- **THEN** the criterion stays failed and the report names that run
