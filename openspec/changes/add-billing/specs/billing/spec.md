## REMOVED Requirements

### Requirement: Plan limits are enforced where the user works

**Reason**: The free plan's two-workflow cap is dropped; plans limit only features that run on the product's servers.
**Migration**: Replaced by "Plans limit only server features" below.

## ADDED Requirements

### Requirement: Plans limit only server features

Plans MUST limit only features that run on the product's servers, such as email notices, backup and restore, file attachments and Watch emails, and MUST NOT limit the number of local workflows unless a later decision adds such a limit. When a limited feature is chosen, the product MUST offer the upgrade path at that moment. Limits MUST hold while the backend is unreachable.

#### Scenario: Free account turns on email notices

- **WHEN** a free-plan user turns on email notices for a workflow
- **THEN** the side panel says notices need the Solo plan and links to the upgrade page

#### Scenario: Limits hold offline

- **WHEN** the backend is unreachable
- **THEN** the device still shows the plan's limits from its last contact and runs every local workflow

#### Scenario: Many local workflows on the free plan

- **WHEN** a free-plan user approves a tenth workflow
- **THEN** it is approved and scheduled without any plan prompt

### Requirement: Payment events are trusted only when signed

Subscription state MUST change only through payment-provider events whose signature verifies, and each event MUST be applied at most once. A return from checkout MUST NOT change the plan by itself.

#### Scenario: Forged event

- **WHEN** a webhook arrives with an invalid signature
- **THEN** it is rejected and no subscription changes

#### Scenario: Event delivered twice

- **WHEN** the provider delivers the same payment event twice
- **THEN** it is applied once and one payment is recorded

### Requirement: Enforcement starts with the public launch

While billing enforcement is switched off, every account MUST keep all server features and the plan MUST only be reported. Pilot accounts MUST keep all server features in either state.

#### Scenario: Before launch

- **WHEN** an account with no subscription backs up a workflow while enforcement is off
- **THEN** the backup succeeds

### Requirement: Backups outlive a lapsed plan for 90 days

When a paid period ends without renewal, stored backups MUST be kept for 90 days and then deleted, and the user MUST be emailed when the period ends and seven days before deletion.

#### Scenario: Return within 90 days

- **WHEN** a lapsed customer pays again 60 days after their period ended
- **THEN** their earlier backups are restorable

### Requirement: Pilot payments are recorded automatically

A paid invoice for a pilot account MUST add a payment entry to the pilot records, so the phase 2 gate report counts it without a manual entry.

#### Scenario: Second-month invoice

- **WHEN** a pilot account's second monthly invoice is paid
- **THEN** the gate report counts that pilot as paying for a second month
