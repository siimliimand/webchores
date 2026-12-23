# Spec Delta

## ADDED Requirements

### Requirement: The user is told that the AI acts by itself

The start screen MUST say, before every build, that the AI will click and type on this site by itself in the user's signed-in browser, that it can send or delete things, that this cannot be undone, and that "Stop" halts it. The privacy policy and Help MUST say the same.

#### Scenario: Before the first action

- **WHEN** a user writes a sentence on the start screen
- **THEN** the warning is visible beside the start button, and nothing on the site has been touched
