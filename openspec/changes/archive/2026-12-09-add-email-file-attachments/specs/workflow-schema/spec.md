## ADDED Requirements

### Requirement: An email notice may attach one earlier file

An `email_notice` output step MAY name one earlier `download` or `save_page` step whose file it attaches. Validation MUST reject an attachment that names a missing step, a later step, a step of another type, or appears on a non-email output, and the approval screen MUST state that the file passes through the server to the user's email.

#### Scenario: Valid attachment

- **WHEN** a workflow's email notice attaches the `download` step that precedes it
- **THEN** the document validates and the approval screen says the file will be emailed through the server

#### Scenario: Attachment names a later step

- **WHEN** an email notice attaches a `download` step that comes after it
- **THEN** validation fails naming the output step
