## ADDED Requirements

### Requirement: Published URLs match the origin of record

The privacy policy, the subprocessor list and the store listing's privacy-policy URL MUST all use the production origin of record, and the checked-in documents MUST describe the serving chain truthfully — including who proxies and terminates TLS.

#### Scenario: The listing URL resolves to the served policy

- **WHEN** the store listing's privacy-policy URL is opened
- **THEN** it resolves to the live policy served at the origin of record

#### Scenario: Documents follow a domain move

- **WHEN** the origin of record changes
- **THEN** the checked-in policy and subprocessor documents are updated in the same change, before the next public build or listing edit
