## ADDED Requirements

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
