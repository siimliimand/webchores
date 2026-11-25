# Device Sync Specification

## Purpose

Define the small backend's contract with the extension: pairing devices to an account, backing up workflows with their versions, receiving run results, and noticing when an expected run did not happen. The device is the source of truth; a server outage never stops a run.

## Requirements

### Requirement: Devices pair to an account

A user MUST be able to sign in to an account and pair an extension installation to it. The web app MUST show the paired devices and their status. Accounts MUST support two-factor sign-in.

#### Scenario: Pair a new device

- **WHEN** the user signs in from a fresh extension installation
- **THEN** the installation is paired to the account and appears in the web app's device list

### Requirement: Workflows are backed up and restorable

The extension MUST back up each workflow with all of its versions and saved test cases to the backend, and the user MUST be able to restore their workflows to a new device. The server copy MUST be treated as a backup, never as the source of truth, and a restored workflow MUST stay unscheduled until the user approves it on the new device.

#### Scenario: Restore to a new device

- **WHEN** the user pairs a replacement device and restores
- **THEN** the workflows, versions and test cases come back on the new device

#### Scenario: Restored workflow waits for approval

- **WHEN** a workflow has been restored to a new device
- **THEN** it does not run or schedule there until the user approves it on that device

### Requirement: Drafts do nothing until approved on the device

The backend MUST deliver workflow versions only as drafts. A draft MUST NOT run, schedule or notify until the extension has stored the user's approval on the device.

#### Scenario: Draft arrives from the server

- **WHEN** the backend delivers a drafted or repaired version
- **THEN** it sits as a draft in the side panel until the user approves it on the device

### Requirement: Run results are received after every run

The backend MUST accept a run result with status and step log after every run. Results MUST NOT include page content by default, and downloaded files MUST arrive only for workflows where the user chose email delivery.

#### Scenario: Result ingested

- **WHEN** a run finishes on the device
- **THEN** the backend stores the result and step log for that run

### Requirement: Missed runs are detected and reported

The backend MUST know when each scheduled workflow's next result is due. If no result has arrived by the end of the workflow's late-run window, the backend MUST email the user about the missed run.

#### Scenario: Missed run email

- **WHEN** the late-run window of a scheduled run ends without a received result
- **THEN** the backend emails the user that the run did not happen

### Requirement: Expected runs are reconciled against received results

The backend MUST regularly compare its expected-run schedule against received results and sent missed-run notices, and surface discrepancies, so that a lost result, a broken schedule or a failed detector becomes visible instead of silent.

#### Scenario: Discrepancy found

- **WHEN** reconciliation finds an expected run past its late-run window with neither a received terminal state nor a sent missed-run notice
- **THEN** the discrepancy is surfaced to the user and logged for us

### Requirement: A server outage never stops runs

Scheduling, execution, sign-in handling and file capture MUST work while the backend is unreachable. Only teaching, repair, backup and email notifications MAY depend on the backend.

#### Scenario: Offline day still runs

- **WHEN** the backend is down at a workflow's due time
- **THEN** the run still starts on the device and its result is delivered later
