# Spec Delta

## ADDED Requirements

### Requirement: Numbers are compared by their value

A number comparison MUST ignore spaces, thousands signs, currency and unit around the number. When a side holds no number or more than one, the comparison MUST NOT be met, whatever its operator, and the run log MUST say so without the value.

#### Scenario: Price with currency

- **WHEN** the page shows "1 299,00 €" with a decimal comma and the condition is "less than 1500"
- **THEN** the condition is met

#### Scenario: Price on request

- **WHEN** the page shows "Ask for price" and the condition is "does not equal 100"
- **THEN** the condition is not met and the log names the step

### Requirement: One path runs, then both go on together

A run MUST do the steps of exactly one path and then go on with the step behind both. With "all", every comparison MUST be met for the first path; with "any", one is enough. The log MUST show which path was taken and list the other path's steps as not needed.

#### Scenario: Otherwise path

- **WHEN** the condition is not met and the other path has two steps
- **THEN** those two run, no step of the first path runs, and the run goes on behind both

#### Scenario: Empty path at the end

- **WHEN** the condition is not met, there is no other path and nothing follows
- **THEN** the run ends `succeeded`

#### Scenario: Worker stopped inside a path

- **WHEN** Chrome stops the service worker between two steps of a path
- **THEN** the run goes on with the next step of that path

### Requirement: Each tab stays as it was left

A run MUST do its steps in the tab chosen last. Going to an open tab without an address MUST NOT reload it. Every tab MUST be opened in the automation window, and the window MUST NOT be brought to the front. All tabs of a run MUST be closed when its first tab would be.

#### Scenario: Back to the first tab

- **WHEN** a run filters a list in `main`, reads a price in "Prices" and returns to `main`
- **THEN** the filtered list is still there and was not loaded again

#### Scenario: Same tab for every item

- **WHEN** a repeat over 30 items opens "Prices" for each
- **THEN** one tab "Prices" is used 30 times

### Requirement: A lost tab interrupts the run

When any tab of a run that is still needed is closed, the run MUST be treated as interrupted, as for its only tab today. A restarted run MUST NOT use tabs of the earlier attempt.

#### Scenario: User closes the second tab

- **WHEN** the user closes "Prices" while the run works in `main` and a later step needs it
- **THEN** the run starts again within the usual limits, or continues its repeat from saved progress

### Requirement: A failing step names its tab

The report of a failed step, and the page shown for a sign-in or a captcha, MUST be those of the tab in which the step ran.

#### Scenario: Sign-in in the second tab

- **WHEN** the site in "Prices" asks to sign in
- **THEN** the request names that site, and the run goes on in that tab after signing in
