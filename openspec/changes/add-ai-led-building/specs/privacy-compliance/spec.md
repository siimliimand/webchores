# Spec Delta

## ADDED Requirements

### Requirement: The user knows that page text goes to the AI

Before the first AI request of an installation, the start screen MUST say in one plain sentence that the text of the pages the user works on is sent to the AI while building, that values typed into fields are hidden, and link to the full explanation. Starting a session MUST be the user's agreement. Values read from a page during a session MUST NOT be sent as results of a step, with one exception: when the job depends on what one field says, the short texts of that field on the items looked at MUST be sendable, masked like the page text and at most 60 characters each. The privacy policy MUST name this exception.

#### Scenario: First session

- **WHEN** the user opens the start screen for the first time
- **THEN** the sentence stands next to the start button, and nothing is sent before it is pressed

#### Scenario: Own key

- **WHEN** a session on an own key sends its first request
- **THEN** its full text can be opened before it is sent

#### Scenario: Texts of a checked field

- **WHEN** ten ads were looked at for their job type
- **THEN** the next request holds the texts of the job type with their counts, and of the other fields at most the captions

#### Scenario: Value read

- **WHEN** a step read "2000 €" and the user confirmed it
- **THEN** the next request says that the value was read and does not repeat "2000 €" as its result
