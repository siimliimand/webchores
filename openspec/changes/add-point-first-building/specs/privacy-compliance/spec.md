# Spec Delta

## ADDED Requirements

### Requirement: The AI gets a group's size, not its contents

For a chosen group the AI MUST get only the picked element's outline entry and the number of elements. The names, texts and addresses of the others MUST NOT be sent because of the choice, beyond what the page's masked outline already holds.

#### Scenario: List of customers

- **WHEN** the user chooses all 40 rows of a customer list that is longer than the outline holds
- **THEN** the request says 40 and contains no customer name that is missing from the outline

### Requirement: Results of tried items stay on the device

The values and item names shown when steps are tried on other items MUST NOT be sent to the AI or the backend, and MUST be deleted when the session ends. The AI MUST get at most how many items were tried, matched and failed.

#### Scenario: Next instruction after trying

- **WHEN** 3 items were tried and the user sends the next instruction
- **THEN** the request may say that 3 were tried and 1 matched, and contains none of the values

### Requirement: Compared captions stay on the device

When the user's words are compared with a picked element, the values next to the captions MUST be shown only in the panel.

#### Scenario: Salary and bonus

- **WHEN** the panel asks whether "Palk: 2450 €" or "Boonus: 300 €" is meant
- **THEN** the next AI request contains neither value
