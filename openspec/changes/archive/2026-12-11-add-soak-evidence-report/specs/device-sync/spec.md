## ADDED Requirements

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
