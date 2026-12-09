## MODIFIED Requirements

### Requirement: Waiting is a reported state, not an ending

While a run waits for the user it MUST be in one of two waiting states, `sign-in-requested` or `ask-human`, and the backend MUST be told. A waiting scheduled run MUST reach a terminal state no later than the end of its late-run window, becoming `expired-missed` if the user never responds. An on-demand run, which has no late-run window, MUST wait until the user responds or stops it.

#### Scenario: Waiting state reported

- **WHEN** a run pauses for a sign-in or for a question to the user
- **THEN** the backend records the waiting state for that run

#### Scenario: Unanswered question expires

- **WHEN** the late-run window ends while a scheduled run is still waiting
- **THEN** the run becomes `expired-missed` and the user is told

#### Scenario: On-demand sign-in wait does not expire

- **WHEN** an on-demand run has waited for a sign-in for three days
- **THEN** it is still waiting, and it ends only when the user signs in or stops it
