## ADDED Requirements

### Requirement: Plan answers never unpair a device

A request refused for a missing plan feature MUST answer `plan-required` naming the feature, and the device MUST keep its pairing and offer the upgrade path. Heartbeats and run-result ingest MUST be accepted for every plan.

#### Scenario: Backup on the free plan

- **WHEN** a free-plan device with enforcement on tries to back up a workflow
- **THEN** it receives `plan-required` naming backup, stays paired and keeps delivering run results

### Requirement: The device learns its plan at each contact

The reply to each device contact MUST carry the account's plan and its features, and the device MUST keep the last values for use while offline.

#### Scenario: Upgrade reaches the device

- **WHEN** the user upgrades in the web app and the device makes its next contact
- **THEN** the side panel shows the Solo plan without the upgrade prompts
