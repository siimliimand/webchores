# Sign-In Handling Specification

## Purpose

Make signing in a designed part of some runs instead of an error. The user's sessions stay in their own Chrome; when a site needs a sign-in the product pauses, asks unmistakably, and continues from where it stopped. The product never sees, stores or types credentials.

## Requirements

### Requirement: A run checks the session before working

Every workflow run MUST open the site and confirm it is on the expected page before acting. If the page is a sign-in page instead, the run MUST pause, save its state, and raise a sign-in request rather than fail.

#### Scenario: Session expired

- **WHEN** a run starts and lands on the site's sign-in page
- **THEN** the run pauses and a sign-in request is raised instead of the run failing

### Requirement: Sign-in requests are unmistakable

A sign-in request MUST appear as a toolbar badge state and as an email saying that the site needs the user to sign in, with an action that brings the automation window forward. The request MUST also be visible in the side panel.

#### Scenario: Badge and email

- **WHEN** a sign-in request is raised
- **THEN** the toolbar badge shows the needs-sign-in state and an email with a bring-window-forward action is sent

### Requirement: Runs resume from the paused step

After the user signs in and the expected page appears, the run MUST continue from the paused step. The run MUST wait until the end of its late-run window; if the user never signs in, the run MUST end as `expired-missed` and be reported, never silently dropped.

#### Scenario: Continue after sign-in

- **WHEN** the user signs in and the extension sees the expected page
- **THEN** the run resumes from the step that paused

#### Scenario: Never signed in

- **WHEN** the late-run window ends without a sign-in
- **THEN** the run ends as `expired-missed` and the user is told

### Requirement: An early check warns before runs are due

At the start of each day on which a scheduled run is due, the extension MUST open the site once and check the session. If the user is signed out, the sign-in request MUST be raised at that moment, while the user is likely at the computer. Two or more sites needing sign-in MUST be grouped into one list rather than separate requests.

#### Scenario: Early request while the user is present

- **WHEN** the early check on a due day finds a signed-out session
- **THEN** the sign-in request appears before the run is due

#### Scenario: Several sites grouped

- **WHEN** the early check finds two or more signed-out sites
- **THEN** one grouped list covers all of them instead of separate requests

### Requirement: Credentials are never handled

The sign-in flow MUST let the user sign in by hand, with their own password manager and 2FA. The extension MUST NOT read, store, type or relay passwords, cookies or 2FA codes.

#### Scenario: User signs in

- **WHEN** the user answers a sign-in request
- **THEN** they type their credentials themselves and the extension only waits for the expected page

### Requirement: The early check has a defined time and limit

The early check MUST run at the first moment Chrome is running on the due day at or after 06:00 in the workflow's timezone, at most once per site per day across all workflows, and MUST NOT count toward the per-site run cap. If the due time comes first, the run itself is the check. A workflow with `earlyCheck: false` MUST NOT be checked early.

#### Scenario: Chrome opened before six

- **WHEN** Chrome starts at 05:30 on a due day and the workflow is due at 10:00
- **THEN** the early check runs at 06:00, not at 05:30

#### Scenario: Two workflows on one site

- **WHEN** two workflows on the same site are due on the same day
- **THEN** the site is checked once that day
