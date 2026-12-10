## ADDED Requirements

### Requirement: Hosted drafting needs the hosted-AI entitlement

The hosted route MUST be offered in the route picker to every user, and MUST send a request only for a paired account with the hosted-AI entitlement. Without it the panel MUST show the upgrade path when the route is chosen.

#### Scenario: Free account picks hosted

- **WHEN** a paired free-plan user chooses the hosted route
- **THEN** no request is sent and the panel links to the upgrade page

#### Scenario: Solo account drafts

- **WHEN** a Solo user drafts on the hosted route
- **THEN** the answer is parsed, validated and stored as an unapproved draft version as on the other routes

### Requirement: Hosted AI caps are enforced on the server

The server MUST refuse a hosted request that would exceed the account's monthly AI cost cap or the workflow's daily attempt cap, whatever the device reports. The panel MUST state which cap was reached and when it resets, and MUST offer the other routes.

#### Scenario: Monthly cap reached

- **WHEN** an account's month-to-date hosted AI cost has reached its cap
- **THEN** the request is refused with the month scope and reset time, and the panel offers the own-key and copy-and-paste routes

#### Scenario: Modified client floods one workflow

- **WHEN** a client sends an eleventh hosted request for one workflow within a rolling day
- **THEN** the server refuses it with the workflow scope

### Requirement: Hosted AI cost is attributed

Every hosted AI call MUST record the account, the workflow, the purpose (draft or repair), the model, the token counts and the cost, and MUST NOT record any prompt or answer text.

#### Scenario: Repair call recorded

- **WHEN** a hosted repair request completes
- **THEN** one usage row exists with purpose repair and the workflow's id, and no text column exists to hold content
