## ADDED Requirements

### Requirement: The free plan includes one hosted workflow

A free account MUST be able to build one workflow on hosted AI. The trial MUST count as used only when a guided-session workflow built on it is first approved, and abandoned sessions MUST NOT use it up.

#### Scenario: First approval uses the trial

- **WHEN** a free user approves the first version of a workflow built on the trial
- **THEN** the account's trial is marked used with that workflow's id

### Requirement: The trial workflow's repairs stay free within a monthly count

Hosted repairs of the trial workflow MUST be allowed without the hosted-AI entitlement up to the monthly repair count. Hosted edits of that workflow MUST need the entitlement.

#### Scenario: Repair after a site change

- **WHEN** the trial workflow breaks because its portal changed, and the account has repairs left this month
- **THEN** the hosted repair request is accepted

#### Scenario: Edit request

- **WHEN** a free user asks the hosted AI to add a step to the trial workflow
- **THEN** the request is refused and the panel offers the upgrade path and the own-key route

### Requirement: Trial rules wait for enforcement

While billing enforcement is off, hosted AI MUST be allowed as if entitled, and the trial state and trial costs MUST still be recorded.

#### Scenario: Pilot user before launch

- **WHEN** a pilot account builds a second workflow on hosted AI with enforcement off
- **THEN** the request is accepted and the trial state shows used after the first approval
