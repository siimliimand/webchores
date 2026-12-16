# Spec Delta

## ADDED Requirements

### Requirement: Generated ids are not used to find elements

Locators made while recording or building MUST NOT depend on an id or attribute value that the site appears to generate on each page load. Ids that contain a plain record number MUST stay usable.

#### Scenario: List with a new id on each load

- **WHEN** a list's id is `jobs_list_6b223fdd36ae1` on one load and `jobs_list_6b2247b17ec5d` on the next
- **THEN** the locator made on the first load finds all items of the list on the second

#### Scenario: Record number

- **WHEN** an element's id is `item-1069429`
- **THEN** the id may be used
