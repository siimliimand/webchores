# Spec Delta

## ADDED Requirements

### Requirement: Targets inside the current item stay in it

A run MUST look for a target inside the current item only within that item, also when the same locator finds elements elsewhere. The target MUST count as missing when the item does not contain it. More than one match within the item MUST be treated like several matches of any other target.

#### Scenario: Missing price

- **WHEN** the second of three products has no price and the price is optional
- **THEN** the rows hold the first price, an empty value and the third price, in that order

#### Scenario: Item disappeared

- **WHEN** the current item is no longer on the page when the step reads it
- **THEN** the step fails as a changed page and no other item's value is used

### Requirement: A repeat can stay on its list

A repeat whose steps do not leave the list MUST go from item to item without loading the page again.

#### Scenario: Twenty rows

- **WHEN** a repeat reads two values from each of 20 rows
- **THEN** the page is loaded once and 20 rows are saved
