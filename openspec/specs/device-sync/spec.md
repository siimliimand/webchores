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

The backend MUST know when each scheduled result is due. If none has arrived by the end of the late-run window and the device made contact after the due time, the backend MUST email the user about the missed run. If the device made no contact since before the due time, the backend MUST NOT email and MUST hold the run as awaiting the device until a state arrives.

#### Scenario: Computer on, no result

- **WHEN** the device made contact after a due time and the late-run window ends without a result
- **THEN** the backend emails the user that the run did not happen

#### Scenario: Computer off

- **WHEN** the device made no contact from before a due time until the end of its late-run window
- **THEN** no missed-run email is sent and the run is held as awaiting the device

#### Scenario: Device returns

- **WHEN** a device returns and delivers `expired-missed` for a run held as awaiting the device
- **THEN** the run is settled with that state and no email is sent

### Requirement: Expected runs are reconciled against received results

The backend MUST regularly compare expected runs against received states and sent notices, and surface discrepancies for the user and for us. A run awaiting a device that has not made contact since the run began awaiting it is not a discrepancy. It becomes one once more than one hour has passed since the device's first contact after that, with still no state.

#### Scenario: Discrepancy found

- **WHEN** reconciliation finds an expected run past its window with no terminal state and no sent notice, whose device has made contact for over one hour since
- **THEN** the discrepancy is surfaced to the user and logged for us

#### Scenario: Offline device is not a discrepancy

- **WHEN** reconciliation finds a run awaiting a device that has made no contact since the due time
- **THEN** nothing is surfaced

#### Scenario: Returned device keeps contact but never delivers

- **WHEN** a device returns, keeps making contact every 15 minutes, and after 61 minutes has still not delivered a state for a run awaiting it
- **THEN** the discrepancy is surfaced

### Requirement: Devices make regular contact

While Chrome runs, a paired extension MUST contact the backend at service-worker start and at least every 15 minutes, and the backend MUST record the time of every authenticated contact. Each contact MUST list, per locally approved schedule, the time of the alarm Chrome actually holds, and MUST name schedules without an alarm. The backend MUST surface those at once. Missed-run decisions MUST use the server-recorded time.

#### Scenario: Missing alarm on a running device

- **WHEN** a schedule's alarm is deleted while Chrome keeps running
- **THEN** the next contact names that schedule as missing, the backend surfaces a discrepancy at once, and the device re-arms the alarm

#### Scenario: Stored schedule is not proof of an alarm

- **WHEN** a schedule is stored and approved on the device but Chrome holds no alarm for it
- **THEN** the contact does not report a next due time for it

#### Scenario: Idle Chrome is seen

- **WHEN** Chrome has been open for an hour with no run
- **THEN** the backend's last-contact time for the device is at most 15 minutes old

### Requirement: One email per offline period

When a device with registered schedules has made no contact for longer than the account's offline-alert threshold (default 3 days) and at least one of its runs is awaiting it, the backend MUST send one email naming the device and the waiting runs. No further offline email MAY be sent for that device until it has made contact again.

#### Scenario: Computer left off for a week

- **WHEN** a device stays off for seven days with a daily schedule and a 3-day threshold
- **THEN** exactly one offline email is sent, after about three days

#### Scenario: Next offline period

- **WHEN** the device makes contact and later goes offline beyond the threshold again
- **THEN** one new offline email is sent

### Requirement: A server outage never stops runs

Scheduling, execution, sign-in handling and file capture MUST work while the backend is unreachable. Only teaching, repair, backup and email notifications MAY depend on the backend.

#### Scenario: Offline day still runs

- **WHEN** the backend is down at a workflow's due time
- **THEN** the run still starts on the device and its result is delivered later

### Requirement: A workflow is scheduled on one device at a time

The backend MUST record one owning device per workflow schedule. When another paired device approves the same workflow, its approval screen MUST name the current owner, the schedule MUST move to the approving device, and the former owner MUST disable its local schedule at its next contact and tell the user. A result from a device that no longer owns the schedule MUST be stored and flagged.

#### Scenario: Restore on a new laptop

- **WHEN** a workflow scheduled on laptop A is restored and approved on laptop B
- **THEN** the backend expects runs only from B, and A disables its schedule at its next contact with a notice

#### Scenario: Late run from the former owner

- **WHEN** laptop A delivers a result for the workflow after ownership moved to B
- **THEN** the result is stored and flagged as coming from a non-owning device

### Requirement: A device outlives its account's deletion

When the backend reports that a device's account was deleted, the extension MUST clear its pairing, stop every sync call, keep all local workflows, schedules and runs, and tell the user once that it continues in local-only mode.

#### Scenario: Paired device after deletion

- **WHEN** the account a device is paired to is deleted and the device next contacts the backend
- **THEN** the device shows itself as unpaired with a one-time notice, makes no further backend calls, and its next scheduled run still happens

### Requirement: Backups keep test cases, ratings and levels

A workflow's backup MUST include its test cases, ratings and autonomy level, and a restore to another device MUST bring them back with the workflow. A restored level MUST NOT be higher than the level recorded in the backup.

#### Scenario: Restore to a new computer

- **WHEN** a workflow with three test cases at level 3 is restored on a new paired device and approved there
- **THEN** the three cases are present and gate the next version

### Requirement: Workflow changes on the server are recorded with the change

Every backup, restore, reported approval, schedule move and workflow deletion MUST write its audit entry in the same transaction as the change itself.

#### Scenario: Backup write fails

- **WHEN** storing a backed-up version fails
- **THEN** no audit entry for it exists

#### Scenario: Schedule moves to a second device

- **WHEN** approving a workflow on a second device moves its schedule there
- **THEN** one schedule-moved entry names both devices' ids

### Requirement: Backed-up versions carry their provenance

Every version MUST record once, at creation, where it came from (recording, AI draft and its route, repair, import, sample or restore), and the backup MUST carry that record. Provenance MUST NOT be part of the workflow document and MUST NOT change validation, the diff or approval.

#### Scenario: Copy-and-paste draft backed up

- **WHEN** a version drafted by copy and paste is backed up
- **THEN** the server copy records source ai and route paste

#### Scenario: Restore keeps provenance

- **WHEN** a version drafted on the hosted route is restored on a new device
- **THEN** its provenance still says source ai and route hosted

### Requirement: Connector drafts reach the device on its next contact

The heartbeat reply MUST announce pending connector drafts. The device MUST pull them, validate each one itself, import valid ones as unapproved draft versions, discard invalid ones with a visible reason, and acknowledge every draft, after which the server deletes it.

#### Scenario: Device was off

- **WHEN** a draft is submitted while the device is off and Chrome starts the next morning
- **THEN** the first heartbeat reply announces it and the draft appears as an unapproved version

#### Scenario: Draft fails device validation

- **WHEN** a pulled draft fails validation on the device
- **THEN** it is not imported, the panel shows why, and the server no longer holds it

### Requirement: The server keeps each run's waiting periods

When a run reports a waiting state, the server MUST record the wait's kind, site origin and start, and MUST record its end when the same run next reports another state. Re-delivery of the same waiting state MUST NOT open a second wait. The run's own record MUST keep its current last-write-wins meaning.

#### Scenario: Wait then success

- **WHEN** a run reports sign-in-requested and later reports succeeded
- **THEN** the run shows succeeded and one closed sign-in wait with its site, start and end is kept

#### Scenario: Re-delivered wait

- **WHEN** the device delivers the same sign-in-requested entry twice
- **THEN** exactly one open wait exists for that run

### Requirement: Contacts are counted per device and day

The server MUST count heartbeats per device per day and MUST NOT store the time of each contact. The counts MUST be deleted with the run history retention.

#### Scenario: Idle Chrome for a day

- **WHEN** a device sends heartbeats every 15 minutes for a full day
- **THEN** that device's count for the day is 96 and no per-contact times exist

### Requirement: Download steps report their capture method

The step log of a download step MUST carry the capture method that produced the file, and the server MUST store it.

#### Scenario: Watched download

- **WHEN** a download succeeds through the chrome.downloads watch method
- **THEN** the stored step log for that step names the watch method
