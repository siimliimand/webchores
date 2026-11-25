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

A run MUST end in one of these terminal states: succeeded, failed-and-notified, sign-in-requested, ask-human (paused), or expired-missed. The result MUST be delivered to the backend, or queued on the device and delivered when the backend is reachable again. A scheduled run MUST never end without a state.

#### Scenario: Scheduled run always accounted for

- **WHEN** any scheduled run finishes or expires
- **THEN** the backend holds a matching terminal state for it

#### Scenario: Backend unreachable during a run

- **WHEN** a run finishes while the backend cannot be reached
- **THEN** the result is queued on the device and delivered when the backend is reachable again

### Requirement: Status is visible in the side panel and the badge

The side panel MUST show each workflow's last run, the current run and pending questions. The toolbar badge MUST reflect the device state: idle, running, needs sign-in, or needs attention.

#### Scenario: Badge shows needs sign-in

- **WHEN** a run raises a sign-in request
- **THEN** the toolbar badge switches to the needs-sign-in state until the user responds

### Requirement: A kill switch halts everything

The extension MUST provide a stop control that immediately halts the active run, holds queued runs, and marks the interrupted runs with an explicit state.

#### Scenario: Stop pressed mid-run

- **WHEN** the user presses the stop control
- **THEN** the active run stops at its current step, queued runs are held, and both are recorded

### Requirement: Email notices say what ran and carry nothing extra by default

The default run notice MUST state which workflow ran, when, and whether it succeeded. It MUST NOT include page content or attached files unless the user chose that for the workflow.

#### Scenario: Default notice

- **WHEN** a run with default settings completes
- **THEN** the email names the workflow and the outcome, with no page content and no attachment
