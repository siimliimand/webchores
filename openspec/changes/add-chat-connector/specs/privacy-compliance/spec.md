## ADDED Requirements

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
