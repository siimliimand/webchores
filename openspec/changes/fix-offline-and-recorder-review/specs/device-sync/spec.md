## MODIFIED Requirements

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
