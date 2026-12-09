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
