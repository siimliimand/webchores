## ADDED Requirements

### Requirement: A workflow is scheduled on one device at a time

The backend MUST record one owning device per workflow schedule. When another paired device approves the same workflow, its approval screen MUST name the current owner, the schedule MUST move to the approving device, and the former owner MUST disable its local schedule at its next contact and tell the user. A result from a device that no longer owns the schedule MUST be stored and flagged.

#### Scenario: Restore on a new laptop

- **WHEN** a workflow scheduled on laptop A is restored and approved on laptop B
- **THEN** the backend expects runs only from B, and A disables its schedule at its next contact with a notice

#### Scenario: Late run from the former owner

- **WHEN** laptop A delivers a result for the workflow after ownership moved to B
- **THEN** the result is stored and flagged as coming from a non-owning device
