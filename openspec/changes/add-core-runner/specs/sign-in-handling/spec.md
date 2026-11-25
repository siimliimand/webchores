## ADDED Requirements

### Requirement: Sign-in requests are raised only for sign-in pages

The extension MUST raise a sign-in request only when the page shows a sign-in signal: a sign-in form is present, or the tab has left the workflow's sites for a sign-in provider. When the expected page is missing without such a signal, the run MUST fail with a broken-page report instead of asking the user to sign in.

#### Scenario: Site is down, not signed out

- **WHEN** a run's first step lands on an error page that has no sign-in form
- **THEN** the run ends as `failed-and-notified` with a broken-page report and no sign-in request is raised

#### Scenario: Single sign-on redirect

- **WHEN** a run's first step is redirected to a sign-in provider outside the workflow's sites
- **THEN** a sign-in request is raised

### Requirement: One open sign-in request per site

At most one sign-in request MUST be open per site on a device. A run or early check that finds a site signed out while a request for it is already open MUST join that request instead of sending another email, and every run waiting on that site MUST resume once the sign-in succeeds.

#### Scenario: Early check followed by the run

- **WHEN** the early check raised a sign-in request and the scheduled run then starts while the user is still signed out
- **THEN** the run joins the open request and no second email is sent

#### Scenario: Two workflows on one portal

- **WHEN** two workflows wait on the same site and the user signs in once
- **THEN** both runs resume, one after the other
