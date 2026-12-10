## ADDED Requirements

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
