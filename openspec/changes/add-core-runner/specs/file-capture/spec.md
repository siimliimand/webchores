## ADDED Requirements

### Requirement: Repeated captures replace, never duplicate

When a run saves a file under a name that already exists in the workflow's output folder, because the run was restarted or repeated for the same inputs, the new file MUST replace the earlier one. The extension MUST NOT leave numbered duplicates such as `supplier-2026-10 (1).pdf`.

#### Scenario: Restarted run saves once

- **WHEN** a run is restarted from its first step after it had already saved its file
- **THEN** the output folder holds one file with the declared name

### Requirement: A download that does not finish fails the step

A `download` step MUST wait until the file is completely captured or saved. A download that is interrupted, cancelled or still unfinished at the step's time limit MUST fail the step, and a partial file MUST NOT be reported as the result.

#### Scenario: Connection drops mid-download

- **WHEN** a download is interrupted before the file is complete
- **THEN** the step fails, the run stops with a report, and no partial file is reported as saved
