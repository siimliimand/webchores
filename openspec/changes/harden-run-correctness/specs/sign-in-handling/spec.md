## ADDED Requirements

### Requirement: The early check has a defined time and limit

The early check MUST run at the first moment Chrome is running on the due day at or after 06:00 in the workflow's timezone, at most once per site per day across all workflows, and MUST NOT count toward the per-site run cap. If the due time comes first, the run itself is the check. A workflow with `earlyCheck: false` MUST NOT be checked early.

#### Scenario: Chrome opened before six

- **WHEN** Chrome starts at 05:30 on a due day and the workflow is due at 10:00
- **THEN** the early check runs at 06:00, not at 05:30

#### Scenario: Two workflows on one site

- **WHEN** two workflows on the same site are due on the same day
- **THEN** the site is checked once that day
