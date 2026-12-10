## ADDED Requirements

### Requirement: A broken Watch page offers repair

When a Watch check cannot find its list, the side panel MUST offer a repair alongside the existing broken-page report, and the schedule MUST stay paused until a repaired version is active or the user resumes it.

#### Scenario: List container renamed

- **WHEN** a Watch check reports a broken page and the user accepts a repaired draft
- **THEN** the schedule resumes with the new version and the seen-items list is kept
