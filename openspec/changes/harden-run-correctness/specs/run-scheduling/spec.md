## ADDED Requirements

### Requirement: On-demand runs accept inputs

An on-demand run MUST let the user set the workflow's inputs, prefilled with the values the next scheduled occurrence would use. Time-relative inputs MUST accept an explicit value, such as a specific month.

#### Scenario: Fetch a missed month

- **WHEN** the user starts an on-demand run and sets the month to one that expired while the computer was off
- **THEN** the run fetches that month

### Requirement: A deliberate re-run is confirmed, not skipped

When an on-demand run's idempotency key already succeeded on the device, the extension MUST ask the user whether to fetch again instead of ending the run as `skipped-duplicate`. A confirmed re-run MUST run and be recorded as a re-run. Scheduled runs MUST never bypass the key.

#### Scenario: File deleted by the user

- **WHEN** the user starts an on-demand run for a month that was already fetched and confirms
- **THEN** the run executes and its record marks it as a re-run

### Requirement: Occurrences start when a schedule is enabled

Each schedule MUST record when it was enabled on the device (approval of a new, restored or imported workflow, or resuming a paused schedule). Catch-up MUST NOT consider due times before that moment.

#### Scenario: Restored workflow does not fetch backwards

- **WHEN** a monthly workflow with catch-up policy `each` is restored and approved on a new device
- **THEN** no occurrence due before the approval runs or is recorded as missed

### Requirement: A pending occurrence runs the current version

An occurrence that has not started when a new version is approved MUST run with the new version, keeping its own due time and due-time inputs. A changed trigger MUST apply only to due times after the new version's approval.

#### Scenario: New version approved during a late window

- **WHEN** a new version is approved while an occurrence waits to run late
- **THEN** the occurrence runs with the new version and its original due-time inputs
