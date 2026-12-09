## MODIFIED Requirements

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

The backend MUST regularly compare expected runs against received states and sent notices, and surface discrepancies for the user and for us. A run awaiting a device that has not made contact since its due time is not a discrepancy. It becomes one if the device has made contact for over one hour and still no state arrived.

#### Scenario: Discrepancy found

- **WHEN** reconciliation finds an expected run past its window with no terminal state and no sent notice, whose device has made contact for over one hour since
- **THEN** the discrepancy is surfaced to the user and logged for us

#### Scenario: Offline device is not a discrepancy

- **WHEN** reconciliation finds a run awaiting a device that has made no contact since the due time
- **THEN** nothing is surfaced

## ADDED Requirements

### Requirement: Devices make regular contact

While Chrome runs, a paired extension MUST contact the backend when its service worker starts and at least every 15 minutes, and the backend MUST record the time of every authenticated device contact. Each regular contact MUST list the next due time the device holds for every registered schedule, and the backend MUST surface a registered schedule missing from that list. Missed-run decisions MUST use this server-recorded time, never a time reported by the device.

#### Scenario: Missing alarm on a running device

- **WHEN** a device keeps making contact but its contact no longer lists a next due time for one of its registered schedules
- **THEN** the backend surfaces a discrepancy for that schedule without waiting for its late-run window to end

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
