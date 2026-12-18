# Spec Delta

## ADDED Requirements

### Requirement: An installation is connected without typing a code

The panel MUST be able to open a page of the web app where a signed-in user connects this installation with one button that names the account. The extension MUST accept the connection only from its own web app, only for a request that was started in its panel within the last 10 minutes, and only once. The typed code MUST stay available.

#### Scenario: New account

- **WHEN** a new user chooses "Create a free account", signs up, verifies the email and presses "Connect this Chrome"
- **THEN** the installation is paired to that account without a typed code

#### Scenario: Not started in the panel

- **WHEN** the page is opened from a link and no request was started in the panel
- **THEN** nothing is paired and the page says to start in the extension

#### Scenario: Used twice

- **WHEN** the same request is sent to the extension a second time
- **THEN** it is refused and the pairing stays as it was
