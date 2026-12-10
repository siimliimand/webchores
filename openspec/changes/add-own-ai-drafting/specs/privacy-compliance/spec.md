## ADDED Requirements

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
