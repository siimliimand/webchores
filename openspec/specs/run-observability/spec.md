# Run Observability Specification

## Purpose

Define what a run records, who is told what, and the guarantee that no scheduled run is ever lost silently: every run ends in an explicit terminal state that reaches the backend, the user can see run status at a glance in the side panel and toolbar badge, and one control halts everything on the device.

## Requirements

### Requirement: Every run keeps a step log

Each run MUST produce a log with one entry per step: status, timing, which locator matched, and which checks passed or failed. The log MUST NOT include page content by default.

#### Scenario: Step log recorded

- **WHEN** a run finishes
- **THEN** the run log shows per-step outcomes, timings and matched locators without page content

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

#### Scenario: Backend unreachable during a run

- **WHEN** a run finishes while the backend cannot be reached
- **THEN** the result is queued on the device and delivered when the backend is reachable again

### Requirement: Waiting is a reported state, not an ending

While a run waits for the user it MUST be in one of two waiting states, `sign-in-requested` or `ask-human`, and the backend MUST be told. A waiting scheduled run MUST reach a terminal state no later than the end of its late-run window, becoming `expired-missed` if the user never responds. An on-demand run, which has no late-run window, MUST wait until the user responds or stops it.

#### Scenario: Waiting state reported

- **WHEN** a run pauses for a sign-in or for a question to the user
- **THEN** the backend records the waiting state for that run

#### Scenario: Unanswered question expires

- **WHEN** the late-run window ends while a scheduled run is still waiting
- **THEN** the run becomes `expired-missed` and the user is told

### Requirement: Status is visible in the side panel and the badge

The side panel MUST show each workflow's last run, the current run and pending questions. The toolbar badge MUST reflect the device state: idle, running, needs sign-in, or needs attention.

#### Scenario: Badge shows needs sign-in

- **WHEN** a run raises a sign-in request
- **THEN** the toolbar badge switches to the needs-sign-in state until the user responds

### Requirement: A kill switch halts everything

The extension MUST provide a stop control that immediately halts the active run and records it as `stopped-by-user`. Queued and waiting runs MUST be held until the user releases the stop, and a held run whose late-run window ends MUST become `expired-missed`.

#### Scenario: Stop pressed mid-run

- **WHEN** the user presses the stop control
- **THEN** the active run stops at its current step as `stopped-by-user` and queued runs are held

#### Scenario: Stop released

- **WHEN** the user releases the stop
- **THEN** held runs that are still inside their late-run window start in queue order

### Requirement: Email notices say what ran and carry nothing extra by default

The default run notice MUST state which workflow ran, when, and whether it succeeded. It MUST NOT include page content or attached files unless the user chose that for the workflow.

#### Scenario: Default notice

- **WHEN** a run with default settings completes
- **THEN** the email names the workflow and the outcome, with no page content and no attachment

### Requirement: The user sees what happened while away

When Chrome starts after one or more due times were missed, the extension MUST show in the side panel how many missed occurrences ran late, were superseded and expired, each linked to its run, and MUST mark the toolbar badge until the summary is opened. This MUST work with or without a paired account.

#### Scenario: Return after a weekend

- **WHEN** Chrome starts on Monday after a weekly and a daily workflow missed due times
- **THEN** the side panel lists what ran late, what was superseded and what expired, and the badge is marked until the summary is opened

#### Scenario: Unpaired device

- **WHEN** an unpaired device returns after a monthly occurrence expired
- **THEN** the summary shows the expired occurrence, though no email exists
