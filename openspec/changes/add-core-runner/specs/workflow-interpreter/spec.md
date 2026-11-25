## ADDED Requirements

### Requirement: The run queue survives restarts

Queued runs MUST be persisted on the device and MUST still be queued after Chrome restarts or the extension is updated. A queued run MUST NOT disappear because the service worker stopped.

#### Scenario: Queued run survives Chrome restart

- **WHEN** a run is queued and Chrome is closed and reopened before it starts
- **THEN** the run is still queued and starts when the device is free

#### Scenario: Queued run survives extension update

- **WHEN** the extension is updated while runs are queued
- **THEN** the queued runs are preserved by the update

### Requirement: Waiting runs do not block the queue

A run that is waiting for a sign-in or for the user's answer MUST NOT count as the active run. Other queued runs MUST be able to start while it waits, and the waiting run MUST resume only when no other run is active.

#### Scenario: Another workflow runs during a sign-in wait

- **WHEN** one run is waiting for the user to sign in and a second workflow becomes due
- **THEN** the second run starts without waiting for the sign-in

#### Scenario: Resumed run waits its turn

- **WHEN** the user signs in while another run is active
- **THEN** the waiting run resumes after the active run ends

### Requirement: Runs stay inside the workflow's approved sites

The interpreter MUST open, read and act on pages only on the domains the approved workflow version declares. A `navigate` step whose resolved URL is outside those domains MUST be refused. When a tab leaves the declared domains, for example through a redirect to a sign-in provider, the interpreter MUST NOT read or act there.

#### Scenario: Input points to another site

- **WHEN** an interpolated URL resolves to a domain that is not in the workflow's site list
- **THEN** the step is refused and the run fails with a report naming the step and the domain

#### Scenario: Redirect to an undeclared domain

- **WHEN** a page redirects the automation tab to a domain outside the site list
- **THEN** the interpreter performs no read and no action on that page

### Requirement: Stalled steps time out

Every step MUST have a time limit that is enforced outside the page, so that a frozen, discarded or closed tab cannot leave a run active forever. A step that neither completes nor fails within its limit MUST end the run as `failed-and-notified`.

#### Scenario: Page stops responding

- **WHEN** the page of the active step never reports back
- **THEN** the run fails after the step's time limit with a report naming the step, and the next queued run starts

### Requirement: Interrupted runs restart a bounded number of times

A run interrupted by a Chrome restart, a closed automation tab or a lost page MUST be restarted from its first step at most twice. A third interruption MUST end the run as `failed-and-notified`.

#### Scenario: User closes the automation window

- **WHEN** the user closes the automation window during a run
- **THEN** the run restarts from its first step in a new automation window

#### Scenario: Crash loop ends

- **WHEN** the same run is interrupted a third time
- **THEN** it ends as `failed-and-notified` and is not restarted again

### Requirement: Workflows the build cannot execute are refused before they start

Before a run starts the interpreter MUST check that it can execute every step type in the workflow. A workflow containing a schema-valid step type that this build does not implement MUST be refused with a report naming the step, and MUST NOT be run partially.

#### Scenario: Step type not implemented yet

- **WHEN** a workflow contains a `compare` step and the installed build does not implement it
- **THEN** the run is refused before its first step with a report naming the `compare` step

### Requirement: Permissions are requested at approval and verified at run start

Site access and the `downloads` permission that a workflow version needs MUST be requested when the user approves that version, never during a run. Before a run starts the extension MUST verify those permissions are still granted. If one is missing, the run MUST end as `failed-and-notified` naming the missing permission.

#### Scenario: Approval asks for access

- **WHEN** the user approves a version that visits a site the extension has no access to
- **THEN** the access request appears as part of that approval and the version is not scheduled if it is declined

#### Scenario: Site access revoked later

- **WHEN** a scheduled run starts after the user removed the extension's access to the workflow's site
- **THEN** the run ends as `failed-and-notified` naming the missing site access, without showing a permission prompt
