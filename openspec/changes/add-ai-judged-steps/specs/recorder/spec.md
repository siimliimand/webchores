# Spec Delta

## ADDED Requirements

### Requirement: Other money words lead to the effect question

When a recorded action is not a clear payment button but its own name holds a money word, the review MUST ask whether it changed anything, also when no sent data was seen. A draft MUST NOT be made before the answer. Links that lead to a web address MUST NOT be asked about because of their name.

#### Scenario: Payment history

- **WHEN** the user clicks a button named "Payment history" during a recording and answers that it only shows results
- **THEN** the step is stored as read-only and the draft can be made

#### Scenario: Link with a money word

- **WHEN** the user clicks the link "Payment specialist" and the page sends no data
- **THEN** no question is asked about it

## MODIFIED Requirements

### Requirement: Money-moving actions cannot be confirmed as read-only

A recorded click on a button whose own name is a clear payment phrase (for example "Pay", "Pay now", "Submit payment", "Send money", "Place order", "Confirm payment") MUST stay a `write` step. The effect question MUST NOT offer the read-only answer for it, and the recorder MUST tell the user that version 1 cannot repeat such an action. Links that lead to a web address and text near the element MUST NOT cause this lock.

#### Scenario: Pay button in a recording

- **WHEN** the user clicks a button named "Pay now" during a recording
- **THEN** the step is stored with effect `write`, the user cannot mark it read-only, and the draft is refused by the version 1 interpreter

#### Scenario: Submit payment

- **WHEN** the user clicks a button named "Submit payment" during a recording
- **THEN** the step is stored with effect `write` and the draft is refused

#### Scenario: Payment text beside a button

- **WHEN** the user clicks "Download PDF" beside the text "Payment due"
- **THEN** the step is not locked
