## ADDED Requirements

### Requirement: The submitted build demonstrates its own design

The Web Store build MUST ship a sample workflow as a data file that loads through the same import, validation and on-device approval path as any user-made workflow. Nothing in the build MAY be pre-approved, and the reviewer notes MUST include a walkthrough that imports, edits and runs the sample.

#### Scenario: Reviewer walks the path

- **WHEN** a reviewer imports the bundled sample and edits a step
- **THEN** validation and the approval screen treat it like any user-authored document

### Requirement: The review covers documents delivered by the server

The submitted build MUST include the path by which workflow documents arrive from the backend (backup restore), and the reviewer notes MUST show such a document arriving as an unapproved draft that is validated and approved on the device before it can run.

#### Scenario: Reviewer restores a workflow

- **WHEN** a reviewer pairs the build with the provided test account and restores its backed-up workflow
- **THEN** the workflow arrives as a draft, passes validation, and runs nothing until the reviewer approves it on the device

### Requirement: Listing claims match the build

The listing text and privacy policy MUST describe what the build does — read-only runs, sign-in requests, email notices — and MUST NOT promise capabilities the build lacks. Claims MUST be audited against the shipped features before every submission.

#### Scenario: Claims audit before submission

- **WHEN** the listing and the build are compared before a submission
- **THEN** every claim corresponds to a shipped feature and no missing capability is promised

#### Scenario: Listing says when runs happen

- **WHEN** a reader checks the listing for where jobs run
- **THEN** it states that runs happen only while their computer and Chrome are on, catch up when they return, and never run on our servers
