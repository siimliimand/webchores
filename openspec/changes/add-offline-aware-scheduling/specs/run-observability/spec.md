## MODIFIED Requirements

### Requirement: Every run ends in an explicit terminal state

A run MUST end in exactly one terminal state: `succeeded`, `failed-and-notified`, `expired-missed`, `skipped-duplicate`, `skipped-superseded` or `stopped-by-user`. The result MUST be delivered to the backend, or queued on the device and delivered when the backend is reachable again. A scheduled run MUST never end without a state.

#### Scenario: Scheduled run always accounted for

- **WHEN** any scheduled run finishes, expires or is superseded
- **THEN** the backend holds a matching terminal state for it

#### Scenario: Backend unreachable during a run

- **WHEN** a run finishes while the backend cannot be reached
- **THEN** the result is queued on the device and delivered when the backend is reachable again

#### Scenario: Superseded occurrence

- **WHEN** an occurrence ends as `skipped-superseded`
- **THEN** its record names the occurrence that superseded it

## ADDED Requirements

### Requirement: The user sees what happened while away

When Chrome starts after one or more due times were missed, the extension MUST show in the side panel how many missed occurrences ran late, were superseded and expired, each linked to its run, and MUST mark the toolbar badge until the summary is opened. This MUST work with or without a paired account.

#### Scenario: Return after a weekend

- **WHEN** Chrome starts on Monday after a weekly and a daily workflow missed due times
- **THEN** the side panel lists what ran late, what was superseded and what expired, and the badge is marked until the summary is opened

#### Scenario: Unpaired device

- **WHEN** an unpaired device returns after a monthly occurrence expired
- **THEN** the summary shows the expired occurrence, though no email exists
