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

### Requirement: Users delete their own account

A signed-in user MUST be able to delete their account from the web app after re-entering their password, and their second factor if enrolled. Deletion MUST remove the account, devices, workflows, versions, runs, step logs, schedules and email records in one step, and revoke every session and device token.

#### Scenario: Complete deletion

- **WHEN** a user confirms account deletion with a valid password and second factor
- **THEN** no row referring to the account remains in any backend table, and their sessions and device tokens no longer authenticate

#### Scenario: Session alone is not enough

- **WHEN** a request to delete the account carries a valid session but no fresh password check
- **THEN** the request is refused and nothing is deleted

### Requirement: Users can delete their run history

A user MUST be able to delete all their run results and step logs without deleting the account. Expected runs whose results were deleted MUST NOT be reported afterwards as missed or as discrepancies.

#### Scenario: History deleted

- **WHEN** a user deletes their run history
- **THEN** their run list is empty, and no missed-run email or reconciliation discrepancy follows for those runs

### Requirement: Users can download their data

A user MUST be able to download, after the same re-authentication, one file containing everything the backend holds for their account. The export MUST NOT be stored on the server.

#### Scenario: Export contents

- **WHEN** a user downloads their data
- **THEN** the file contains their profile, devices, every workflow version, runs, step logs, settings, the email log (recipients and what was sent), their devices' schedule registrations with expected runs and approvals, their sessions (sign-in times, IP addresses and user agents, never tokens) and any pilot records about them — and no other account's data

### Requirement: Deletions are recorded without personal data

Each deletion MUST leave a record of when it happened, what kind it was and how many rows it removed. The record MUST NOT contain the email address, account id or any other identifier of the deleted user.

#### Scenario: Deletion record

- **WHEN** an account is deleted
- **THEN** the deletion log gains one entry with time and row counts and no identifier of the user

### Requirement: Own-AI routes send only what the user sees

On the copy-and-paste route, the copied text MUST be exactly what is shown to the user. On the own-key route, the request text MUST be viewable before the first request of each session. Both MUST contain masked placeholders only, never the device's value mapping.

#### Scenario: Masked month

- **WHEN** a recording in which the user typed "October 2026" is drafted on either route
- **THEN** the text sent contains its placeholder and not "October 2026"

### Requirement: The user's AI provider is disclosed as their choice

Before the first draft on an own-AI route, the extension MUST state that the provider is the user's choice under the user's own agreement with it and is not the product's subprocessor. The privacy policy MUST say the same.

#### Scenario: First draft with an API key

- **WHEN** the user starts their first draft with an API key
- **THEN** the disclosure is shown before any request is sent

### Requirement: Own API keys never leave the device

An API key added for drafting MUST be stored only in the extension's local storage, MUST NOT appear in backups, exports, run results or uninstall data, and MUST be removable in one action that also releases the provider's site permission.

#### Scenario: Backup with a key present

- **WHEN** a paired device with an API key backs up its workflows
- **THEN** the backup payload contains no key

#### Scenario: Remove key

- **WHEN** the user removes the key
- **THEN** it is gone from storage and the provider's site permission is released

### Requirement: Users can see the history of their workflows on the server

The web app MUST show, per workflow, every server-side change to it (version backed up, restored, approved as reported by a device, schedule moved, deleted) with its time and the device, session or connector that caused it. Entries MUST hold no workflow content.

#### Scenario: Unknown device restores a workflow

- **WHEN** a workflow is restored on a newly paired device
- **THEN** its history shows a restore by that device with the time

#### Scenario: History has no content

- **WHEN** an audit entry is stored for a backed-up version
- **THEN** it holds the version number and actor, and no part of the document

### Requirement: Sites known to restrict automation are warned about

The extension MUST warn, when the user allows a site and on the approval screen, if the site is on the bundled list of sites whose terms forbid automated access. The list MUST ship with the extension and never be fetched, and the user MAY proceed.

#### Scenario: Allowing a listed site

- **WHEN** the user allows a site on the bundled list
- **THEN** a warning names the restriction and its source, and the user can continue or cancel

### Requirement: The app sends its own security headers

Every web app and API response MUST carry a content security policy that forbids inline and third-party script except the payment provider's script on the billing page, deny framing, send no referrer, forbid content sniffing and require HTTPS.

#### Scenario: Dashboard response

- **WHEN** the dashboard page is requested
- **THEN** the response carries the policy without any third-party script origin

### Requirement: Account endpoints are limited per real client

Sign-in, password reset, two-factor verification and verification-email resend MUST be rate-limited per real client address behind the trusted proxy.

#### Scenario: Two clients behind one edge

- **WHEN** one forwarded client exceeds the sign-in limit and a second client on the same edge then signs in
- **THEN** the first is refused and the second is not

### Requirement: The hosted AI route is disclosed as our subprocessor

Before the first hosted draft, the extension MUST say that the masked recording passes through our server to our AI vendor, named as a subprocessor. The published subprocessor list and privacy policy MUST name that vendor, its location and its retention terms.

#### Scenario: First hosted draft

- **WHEN** a user chooses the hosted route for the first time
- **THEN** the disclosure names our vendor and links to the subprocessor list before anything is sent

### Requirement: Drafting content never rests on our server

Request and response bodies of the hosted drafting relay MUST NOT be written to logs, error reports or any table.

#### Scenario: Marker string in a recording

- **WHEN** a hosted request carries a unique marker string in its masked recording
- **THEN** the marker appears in no log line and no database row after the request

### Requirement: Recordings reach the server only when shared

A recording MUST be uploaded only when the user chooses to draft in their chat, after a preview of exactly what will be sent. The placeholder values MUST never be uploaded.

#### Scenario: Preview matches upload

- **WHEN** the user confirms the preview and shares a recording
- **THEN** the stored recording is byte-identical to the previewed text

### Requirement: Shared recordings are short-lived

A shared recording MUST be deleted when its first draft has reached the device, when the user deletes it or its workflow, or after 30 days, whichever comes first. Account export MUST include shared recordings and account deletion MUST remove them.

#### Scenario: Unused share expires

- **WHEN** a shared recording has no draft after 30 days
- **THEN** the daily sweep deletes it

#### Scenario: Draft arrives

- **WHEN** the device acknowledges the first draft for a shared recording
- **THEN** the recording is deleted within one hour

### Requirement: Connector access is consented and revocable

Connecting a chat app MUST require a signed-in consent that lists what the connector can do, and the user MUST be able to revoke any connected app from settings, after which its next call is refused.

#### Scenario: Revoked app calls

- **WHEN** the user revokes a connected chat app and that app calls a tool
- **THEN** the call is refused as unauthorized

### Requirement: The consent screen names the vendor from its callback

The connector consent screen and the list of connected apps MUST name the chat vendor from the allowlisted callback the client's redirect matched, never from the name the client registered for itself. The registered name MAY be shown only as secondary text.

#### Scenario: Look-alike client name

- **WHEN** a client registered with the name "ChatGPT" requests consent with the Claude callback
- **THEN** the consent screen names Claude as the vendor and shows "ChatGPT" only as the registered name

#### Scenario: ChatGPT client

- **WHEN** a client requests consent with ChatGPT's allowlisted callback
- **THEN** the consent screen names ChatGPT as the vendor

### Requirement: Chat vendors are switched on one at a time

A chat vendor's callbacks MUST be accepted only when that vendor is switched on in the server's configuration, and an authorization request with a switched-off vendor's callback MUST be refused before any code is issued.

#### Scenario: ChatGPT switched off

- **WHEN** only Claude is switched on and a client requests authorization with ChatGPT's callback
- **THEN** the request is refused and no authorization code is issued

### Requirement: Authorization responses identify the issuer

Every authorization response the connector's server sends MUST carry the issuer identifier, including denials and errors.

#### Scenario: User denies consent

- **WHEN** the user denies a connector's consent
- **THEN** the redirect back to the chat app carries the error and the server's issuer
