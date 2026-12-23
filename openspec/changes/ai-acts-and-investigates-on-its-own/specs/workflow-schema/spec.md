# Spec Delta

## ADDED Requirements

### Requirement: A loop can skip items done before

A loop over the items of a list MUST be able to declare that items done in an earlier successful run are skipped. A document without the declaration MUST behave as before.

#### Scenario: Old document

- **WHEN** a workflow made before this change runs
- **THEN** every item is done

### Requirement: A click on an item can open its address

A click step MUST be able to declare that the link's address is loaded in place of a click. Such a step MUST stay inside the allowed sites.

#### Scenario: Address outside the sites

- **WHEN** the item's address is on a site the workflow does not list
- **THEN** nothing is loaded and the run fails that item
