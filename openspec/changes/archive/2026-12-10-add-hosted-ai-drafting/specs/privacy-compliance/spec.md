## ADDED Requirements

### Requirement: The hosted AI route is disclosed as our subprocessor

Before the first hosted draft, the extension MUST say that the masked recording passes through our server to our AI vendor, named as a subprocessor. The published subprocessor list and privacy policy MUST name that vendor, its location and its retention terms.

#### Scenario: First hosted draft

- **WHEN** a user chooses the hosted route for the first time
- **THEN** the disclosure names our vendor and links to the subprocessor list before anything is sent

### Requirement: Drafting content never rests on our server

Request and response bodies of the hosted drafting relay MUST NOT be written to logs, error reports or any table.

#### Scenario: Marker string in a recording

- **WHEN** a hosted request carries a unique marker string in its masked recording
- **THEN** the marker appears in no log line and no database row after the request
