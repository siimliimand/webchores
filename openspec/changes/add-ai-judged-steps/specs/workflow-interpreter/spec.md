# Spec Delta

## ADDED Requirements

### Requirement: A run does not press payment buttons

Immediately before a run clicks a button, it MUST check the button's own name on the page against the fixed list of clear payment phrases. On a match the run MUST NOT click, MUST fail with a reason that names the button, and MUST NOT offer an AI repair or try again. Links that lead to a web address MUST NOT be checked.

#### Scenario: Button changed since approval

- **WHEN** an approved step clicks a button that is now named "Pay now"
- **THEN** the button is not clicked, and the run ends as failed with a reason that names it

#### Scenario: Payment button among the items

- **WHEN** a repeat clicks one button for each item and the fourth is named "Place order"
- **THEN** the fourth button is not clicked and the run ends as failed

#### Scenario: Link with a money word

- **WHEN** a step opens the link "Payment specialist"
- **THEN** the link is opened
