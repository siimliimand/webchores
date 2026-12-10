## ADDED Requirements

### Requirement: Page-changed failures are classified

The interpreter MUST mark a failed step as page-changed, with kind not-found, ambiguous or list-missing, when its target is not found, its target is ambiguous, or a Watch list is missing. It MUST NOT call any AI or change the document while doing so.

#### Scenario: Ambiguous target

- **WHEN** a download locator matches three links
- **THEN** the step result is page-changed with kind ambiguous, and nothing is downloaded

#### Scenario: Assertion fails

- **WHEN** a step's target is found but its expected text never appears
- **THEN** the step result is an ordinary failure, not page-changed
