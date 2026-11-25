# Privacy and Compliance Specification

## Purpose

Keep the product's promises under audit: credentials never leave the user's browser, data stays on the device unless the user chose otherwise, no workflow runs without the user's on-device approval, the extension stays reviewable under Chrome Web Store policy, and the backend handles data to GDPR standards in the EU.

## Requirements

### Requirement: Credentials are never read, stored or sent

The extension MUST NOT read, store, transmit or type passwords, cookies, session tokens or 2FA secrets. Sessions MUST stay in the user's own Chrome profile.

#### Scenario: Audit finds no credentials

- **WHEN** the extension's storage and outgoing traffic are inspected
- **THEN** no password, cookie value or 2FA secret is present

### Requirement: Data leaves the device only by the user's choice

By default, recordings and page snapshots MUST leave the device masked (placeholders, no page content), run results MUST carry no page content, and files MUST stay local. Content such as attached files or the changed lines of a Watch workflow MUST leave the device only when the user opted in for that workflow.

#### Scenario: Default workflow leaks nothing

- **WHEN** a workflow runs with default settings
- **THEN** the backend receives status and timings only, with no page content and no file bytes

### Requirement: Nothing runs without on-device approval

A workflow version MUST NOT run, schedule or notify until the user has approved that version on the device. The approval screen MUST be built by the extension from the workflow document itself, never from text the server sends, and MUST show the steps and the sites the version will visit.

#### Scenario: Stolen account cannot deploy

- **WHEN** an attacker with account access pushes a harmful workflow version
- **THEN** the version stays a draft on devices and runs nothing until a user approves it there

#### Scenario: Approval screen shows sites

- **WHEN** the user reviews a version
- **THEN** the screen lists the steps and the domains the version may visit, built from the document

### Requirement: Page and document text is data, never instructions

Text from pages, downloads and emails MUST be treated as data and MUST NOT be interpreted as instructions to the extension or the AI. AI-produced workflow drafts MUST validate against the workflow schema before anything else happens, and a repair MUST NOT add a site or a write step by itself.

#### Scenario: Injection in a page is ignored

- **WHEN** a page contains text instructing the extension to visit another site
- **THEN** the text is treated as data at most and no step or site is added

### Requirement: The extension ships its own logic only

The extension MUST NOT fetch and execute instructions or logic from a remote source. Workflows are user-authored data, stored on the device and approved on the device; the step vocabulary is fixed and ships with the extension. Reviewer notes explaining this design MUST be maintained with every Web Store submission.

#### Scenario: Workflow is data

- **WHEN** the extension receives a workflow document from the backend
- **THEN** it validates the document against the schema and executes it only after on-device approval

### Requirement: Permissions stay minimal and explained

The extension MUST request site access per site, MUST use optional permissions where possible (such as `downloads`), MUST NOT use `notifications`, `tabs`, `tabGroups` or `webNavigation` in version 1, and MUST NOT include `debugger` in the main extension. The `background` permission MUST be included only if the feasibility spikes support keeping Chrome alive with it.

#### Scenario: Per-site access

- **WHEN** the user allows a site
- **THEN** the extension requests access for that site only and explains what it will do there

### Requirement: The backend meets GDPR-grade handling

The backend MUST be hosted in the EU, encrypt data in transit and at rest, separate data per account, keep an audit log of workflow changes, publish a subprocessor list that includes the AI vendor, and honour deletion on request.

#### Scenario: Deletion on request

- **WHEN** a user asks for deletion
- **THEN** their account, workflows, run logs and recordings are deleted from the backend, and the published subprocessor list names every processor that held them

### Requirement: Retention defaults are short

Run logs MUST be kept 30 days by default. Recordings MUST be kept until their workflow is deleted. Run logs and recordings MUST both be deletable on request.

#### Scenario: Run log expires

- **WHEN** a run log is older than 30 days
- **THEN** the retention job removes it

### Requirement: Usage counters stay on the device

Any distribution instrumentation, such as counting users who click a companion-product link, MUST keep its counters on the device. The extension MUST NOT send the user's browsing history anywhere.

#### Scenario: Counter is local

- **WHEN** the extension counts users who clicked a companion-product link
- **THEN** the count stays in extension storage until the user chooses to share it
