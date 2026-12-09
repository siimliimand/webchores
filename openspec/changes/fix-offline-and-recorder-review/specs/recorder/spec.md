## MODIFIED Requirements

### Requirement: Each action's effect is classified with the user

The recorder MUST note whether each action made the page send data. Any action beyond a plain page load MUST be confirmed with the user before the step can be treated as read-only. A step that sent data and whose effect question is unanswered MUST block draft creation and replay until the user answers.

#### Scenario: Search button confirmed read-only

- **WHEN** the recording shows a click that made the page send data
- **THEN** the user is asked whether it changes anything on the site or only shows results, and the answer is stored with the step

#### Scenario: Unanswered question blocks the draft

- **WHEN** the user creates a draft or starts a replay while a data-sent step has no answer
- **THEN** both are refused with a message naming the step and asking the user to answer first

### Requirement: Money-moving actions cannot be confirmed as read-only

An action whose target or page wording indicates paying, transferring, ordering or confirming a purchase (for example "Pay", "Payment", "Transfer", "Send money", "Wire", "Place order", "Confirm payment") MUST stay a `write` step. The effect question MUST NOT offer the read-only answer for it, and the recorder MUST tell the user that version 1 cannot repeat such an action.

#### Scenario: Pay button in a recording

- **WHEN** the user clicks a button named "Pay now" during a recording
- **THEN** the step is stored with effect `write`, the user cannot mark it read-only, and the draft is refused by the version 1 interpreter

#### Scenario: Submit payment

- **WHEN** the user clicks a button named "Submit payment" during a recording
- **THEN** the step is stored with effect `write` and the draft is refused
