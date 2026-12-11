## ADDED Requirements

### Requirement: Connector tools declare whether they change anything

Each connector tool MUST declare whether it is read-only. Listing and reading shared recordings and reading the drafting guide MUST be declared read-only, and submitting a draft MUST NOT be.

#### Scenario: Tool list read by a chat app

- **WHEN** a connected chat app lists the connector's tools
- **THEN** three tools are marked read-only and submit_draft is not

#### Scenario: Draft from ChatGPT

- **WHEN** a ChatGPT workspace member's chat submits a valid workflow for a shared recording
- **THEN** the member's device imports it as an unapproved draft version, as for Claude
