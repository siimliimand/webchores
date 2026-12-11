# Pilot Metrics Specification

## Purpose

Make the phase 2 gate honest: the operator records each pilot's commercial facts (price group, deposit, converted price, start date, manual payments) and support time in two buckets, and one command turns those records plus the run and approval history into every gate number — shares with raw counts, support minutes per paying customer per month, repairs per workflow per month, run outcomes by state and sign-in requests per site. Definitions are code with fixture tests, fixed before the pilot starts; results within one user of a threshold are undecided, not passed or stopped.

## Requirements

### Requirement: Pilot commercial facts are recorded per account

The operator MUST be able to record per pilot account the price group seen, the deposit and its date, the converted price, the pilot start date and each manual payment with its date. Records MUST be append-only; corrections MUST be new entries.

#### Scenario: Correction keeps history

- **WHEN** the operator corrects a payment recorded with the wrong date
- **THEN** both the original and the correcting entry remain, and the report uses the corrected value

### Requirement: Support time is logged in two buckets

Support time MUST be recorded per account in half-hour blocks with a date and a bucket, `setup` or `ongoing`, and optionally a workflow and a note.

#### Scenario: Entry rounded to blocks

- **WHEN** the operator logs 40 minutes of ongoing support
- **THEN** the entry is stored as two half-hour blocks in the ongoing bucket

### Requirement: One command produces the phase 2 gate numbers

A report command MUST compute, in total and per price group: share of active pilots who paid a second month, share of workflows live at four weeks, ongoing and setup support minutes per paying customer per month, repairs per workflow per month, run outcomes by state, and sign-in requests per site. Each share MUST show its raw counts.

#### Scenario: Groups reported separately

- **WHEN** the report runs with pilots in both price groups
- **THEN** every number appears for the 15 USD group, the 39 USD group and the total

#### Scenario: Setup time excluded from the pricing number

- **WHEN** an account has 3 hours of setup and 30 minutes of ongoing support in a month
- **THEN** its support minutes per month for the gate are 30, and 180 setup minutes are shown beside it

### Requirement: Liveness and repairs have fixed definitions

A workflow MUST count as live at four weeks only if no expected run in its last four pilot weeks ended expired-missed or failed-and-notified and its schedule is still registered. A repair MUST be an approved version after the workflow's first approval and after the pilot start.

#### Scenario: One missed run

- **WHEN** a workflow has one expected run in its last four pilot weeks that ended expired-missed
- **THEN** it does not count as live

#### Scenario: Setup versions are not repairs

- **WHEN** a workflow got versions 2 and 3 approved before the pilot start and version 4 after it
- **THEN** it counts one repair

### Requirement: Results near a threshold are flagged undecided

When a share is within one user of its gate threshold, the report MUST mark it undecided.

#### Scenario: Half pay, one user from the line

- **WHEN** 4 of 9 active pilots paid a second month against a threshold of half
- **THEN** the report marks second-month payment as undecided

### Requirement: The phase 3 gate is measured per drafting route

One command MUST report, per drafting route, the new accounts in a period that got a working Fetch workflow without our help, and the share. A working workflow MUST be a fetch workflow first approved from an AI draft with a succeeded scheduled run within 14 days. Setup support before that run MUST disqualify it.

#### Scenario: Helped user

- **WHEN** an account's hosted-route workflow succeeds on schedule after a logged setup support entry for that account
- **THEN** the account does not count toward the hosted route's share

#### Scenario: Monthly job not yet due

- **WHEN** a monthly workflow approved on day 1 is first due on day 20
- **THEN** the account is listed as pending and excluded from the share

### Requirement: The free-plan check has fixed numbers

The report MUST give, for active non-pilot accounts created after the launch date, the share ever on a paid plan against the fixed threshold, the share of free accounts per drafting route, and support minutes on free and paid accounts. It MUST state that unpaired devices are not counted.

#### Scenario: Below threshold

- **WHEN** 3 of 200 active post-launch accounts ever paid against a 2% threshold
- **THEN** the report shows 1.5% as below the threshold

### Requirement: Repairs are split by how they were applied

The gate report MUST split repairs per workflow per month into self-applied and approved, without changing which versions count as repairs.

#### Scenario: One of each

- **WHEN** a workflow got one self-applied repair and one approved repair after the pilot start
- **THEN** the report shows two repairs, one self-applied and one approved

### Requirement: The soak gate numbers come from one command

One command MUST report, for a chosen window, every expected run with its final state, the silent failures among them, and a pass line that holds only when there are none. A silent failure MUST be an expected run whose late window has ended that is not terminal, not waiting, and not awaiting its device. An expected run with no result whose late window is still open MUST be listed as pending and not judged.

#### Scenario: Window still open

- **WHEN** an expected run due yesterday has no result and its late window ends in five days
- **THEN** the report lists it as pending and does not count it as a silent failure

#### Scenario: One unsettled run

- **WHEN** one expected run's late window ended two days ago and it has no result, no waiting state and no awaiting-device state
- **THEN** the report lists it by workflow and due time and the pass line says failed

#### Scenario: Device switched off

- **WHEN** an expected run is awaiting its device because the device made no contact after the due time
- **THEN** the run is not counted as a silent failure

### Requirement: Session lifetime is measured per site

The report MUST give, per site, the number of sign-in requests and the median and longest signed-in span, where a span runs from the end of one sign-in wait to the start of the next on the same site. Spans with no later request MUST be shown as open, and a wait that expired MUST NOT start a span.

#### Scenario: Two requests a week apart

- **WHEN** a sign-in wait on a site ends on day 1 and the next sign-in wait on that site starts on day 8
- **THEN** the site's table row shows one closed span of 7 days

#### Scenario: Too few spans

- **WHEN** a site has two closed spans
- **THEN** the median is printed as too few and the longest is still shown

### Requirement: Download methods and contact rates are reported

The report MUST give, per site, how many downloads used each capture method, and per device, the contacts received per day and the offline-period emails sent in the window.

#### Scenario: Mixed methods

- **WHEN** a site's downloads used fetch four times and watch once
- **THEN** the site's row shows fetch 4 and watch 1

### Requirement: A report never covers data that retention removed

The command MUST refuse a window that starts before the oldest retained run data and MUST name the retention limit in its error.

#### Scenario: Window too old

- **WHEN** the operator asks for a window starting 40 days ago with 30-day retention
- **THEN** the command exits with an error naming the 30-day limit and prints no numbers
