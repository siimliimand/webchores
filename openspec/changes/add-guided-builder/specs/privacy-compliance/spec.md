## ADDED Requirements

### Requirement: Page outlines are masked and bounded

A page outline MUST list only visible interactive elements, headings, landmarks and table headers with short ids, roles, names and nearby text, with field values replaced by placeholders. It MUST carry no selectors, no hidden text and no password field, and MUST stay within its size cap.

#### Scenario: Filled search box

- **WHEN** the outline is built for a page whose search box holds "Acme Ltd"
- **THEN** the box's entry carries a placeholder and the outline contains no "Acme Ltd"

#### Scenario: Password field

- **WHEN** the page has a password field
- **THEN** the outline lists no entry for it

### Requirement: Screenshots in a session need consent each time

A screenshot MUST be sent in a guided session only after the model stated a reason and the user agreed to that one screenshot. Field areas MUST be blanked before it leaves the device.

#### Scenario: User declines

- **WHEN** the model asks for a screenshot and the user declines
- **THEN** none is taken, and the next turn says the user declined

### Requirement: A connector with no tools stays off

While the connector offers no tools, its server MUST refuse new authorizations, and apps connected before MUST be revoked with an email notice to the account.

#### Scenario: Claude reconnects after retirement

- **WHEN** a chat app requests authorization after the drafting tools were removed
- **THEN** the request is refused and no code is issued

## MODIFIED Requirements

### Requirement: Own-AI routes send only what the user sees

On the own-key route, the full text of a session's first request, including the page outline, MUST be viewable before it is sent, and every later request MUST be viewable in the panel. All of it MUST contain masked placeholders only, never the device's value mapping.

#### Scenario: Masked month

- **WHEN** a guided session in which the user typed "October 2026" sends a request on the own-key route
- **THEN** the text sent contains its placeholder and not "October 2026"

## REMOVED Requirements

### Requirement: Recordings reach the server only when shared

**Reason**: Sharing a recording existed only for chat drafting, which is removed (decision-log 024).
**Migration**: The upload path and endpoint are deleted; no recording reaches the server.

### Requirement: Shared recordings are short-lived

**Reason**: No recordings are shared any more.
**Migration**: The `shared_recordings` table is dropped after a 7-day notice; open shares are deleted then.
