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

#### Scenario: On-demand sign-in wait does not expire

- **WHEN** an on-demand run has waited for a sign-in for three days
- **THEN** it is still waiting, and it ends only when the user signs in or stops it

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

### Requirement: Waiting, queued and held runs can be stopped

The side panel MUST offer a stop action for every run that is waiting, queued or held. Stopping MUST end the run as `stopped-by-user`, report that state to the backend, and cancel the run's pending alarms. A stopped scheduled occurrence MUST NOT run again on catch-up.

#### Scenario: Stop an on-demand run waiting for sign-in

- **WHEN** the user stops an on-demand run that has waited for sign-in for three days
- **THEN** it ends as `stopped-by-user`, the backend receives that state, and no further alarm fires for it

#### Scenario: Stopped occurrence is not caught up

- **WHEN** the user stops a queued scheduled occurrence and Chrome restarts inside its late-run window
- **THEN** the occurrence does not run again

### Requirement: Stopping a run updates its sign-in request

When a stopped run was waiting for sign-in, the site's sign-in request MUST stay open while another run still waits on that site, and MUST close, with its badge state, when none does.

#### Scenario: Last run on the site

- **WHEN** the user stops the only run waiting for sign-in on a site
- **THEN** the sign-in request for that site disappears from the panel and the badge no longer shows "needs sign-in" for it

#### Scenario: Another run still waits

- **WHEN** two runs wait for sign-in on the same site and the user stops one
- **THEN** the sign-in request stays open for the other run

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

### Requirement: Success notices are limited by default

Success notices MUST follow the workflow's autonomy level: at levels 0 and 2 every successful run MUST notify, and at level 3 no success notice MUST be sent unless the user turned success notices on for that workflow. Failure, sign-in and missed-run notices MUST always be sent.

#### Scenario: Daily job at the quiet level

- **WHEN** a daily workflow at level 3 succeeds and the user has not turned success notices on
- **THEN** no success email is sent and the run appears in the run history

#### Scenario: Failure still notifies

- **WHEN** the same workflow later fails
- **THEN** a failure notice is sent

#### Scenario: Review level notifies every run

- **WHEN** a workflow at level 2 succeeds for the tenth time
- **THEN** a success notice is sent

### Requirement: Attachment notices are not limited

A workflow whose email notice attaches a file MUST get that notice after every successful run, regardless of the default success-notice limit.

#### Scenario: Third success with attachment

- **WHEN** a workflow with an attachment succeeds for the third time with success notices otherwise at their default
- **THEN** the third notice is sent with the file attached

### Requirement: Watch changes always notify

A succeeded Watch check that found changes MUST get its notice regardless of the default success-notice limit. Baseline checks and checks without changes MUST follow the default limit.

#### Scenario: Third check with a new item

- **WHEN** a daily Watch workflow finds a new item on its third successful check, with success notices at their default
- **THEN** a notice is sent saying one new item was found

#### Scenario: Third check without changes

- **WHEN** the same workflow finds nothing new on its fourth check
- **THEN** no notice is sent and the check appears in the run history

### Requirement: Changed lines leave the device only by choice

A Watch notice MUST carry only the number of changes unless the workflow's email output declares `includeChanges`. Declared lines MUST be capped at 50 lines and 10 KB, MUST be held on the server only until the email is sent (at most 72 hours), and MUST NOT be stored in the run history.

#### Scenario: Default notice

- **WHEN** a Watch workflow without `includeChanges` finds three new items
- **THEN** the run result sent to the backend contains the count and no item text

#### Scenario: Lines deleted after sending

- **WHEN** a notice with changed lines has been accepted by the email provider
- **THEN** the backend holds no copy of those lines
