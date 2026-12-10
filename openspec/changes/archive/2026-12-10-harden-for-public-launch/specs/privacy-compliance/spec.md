## ADDED Requirements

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
