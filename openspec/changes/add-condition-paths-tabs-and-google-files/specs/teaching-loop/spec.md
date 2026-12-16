# Spec Delta

## ADDED Requirements

### Requirement: A condition can have several comparisons

Before confirming a condition, the user MUST be able to add further comparisons, each on an element pointed at or a value read before, and to choose "all of these" or "any of these". The card MUST show the result of each comparison and of the whole condition.

#### Scenario: Two values

- **WHEN** the user adds "Price less than 1500" and "Town equals Tartu" with "all of these", and the page shows 1299 and Tallinn
- **THEN** the card shows the first as met, the second as not met and the condition as not met

### Requirement: The user chooses what happens when a condition is not met

After a condition is confirmed, the user MUST choose between leaving out the steps that follow and two paths. Inside a repeat, leaving out means that the item is skipped. The choice MUST be changeable while the condition has no steps after it.

#### Scenario: Skip the item

- **WHEN** the user keeps the simple choice inside a repeat
- **THEN** the workflow does what a condition did before this change

### Requirement: Two paths are built one after the other

With two paths, the panel MUST show which path the next step belongs to, and the user MUST end each path with a button. "If yes" MUST have at least one step; "Otherwise" may stay empty. After both are ended, further steps MUST belong to both.

#### Scenario: Both paths

- **WHEN** the user adds two steps to "If yes", ends it, adds one to "Otherwise" and ends it
- **THEN** the next step stands behind the condition and runs in either case

#### Scenario: Session ended inside a path

- **WHEN** the user chooses "That's everything" while a path is open
- **THEN** the panel names the open path and asks to end it first

### Requirement: A path can be shown on a fitting page

When the shown page does not lead to the path being built, the panel MUST say so. Inside a repeat it MUST offer to look for an item that does, under the limits for trying items. The user MUST also be able to build the path on the shown page or on one opened by hand.

#### Scenario: Fitting item found

- **WHEN** "Otherwise" is next, the shown ad meets the condition and the fourth ad does not
- **THEN** the fourth ad is opened and the next step is made there

#### Scenario: None found

- **WHEN** no tried item leads to the path
- **THEN** the panel says so, returns to the shown item and lets the user build the path there or leave it empty

### Requirement: Both paths end in the same place

When a path ends on another page or in another tab than where the condition was checked, ending it MUST add the way back, and the session MUST go there. When the way back fails, the path MUST stay open and the panel MUST say why.

#### Scenario: Path opened a detail page

- **WHEN** "If yes" opened a detail page and the user ends it
- **THEN** the page with the condition is shown again and the way back is part of the path

### Requirement: The user can open and change tabs

The user MUST be able to add a step that opens a named tab, from an address or from a tab already open in the browser window, and steps that go to a tab opened before. The session MUST then go on in that tab. Opening a new site MUST ask for access to it first. These steps MUST NOT need an AI request.

#### Scenario: Second site

- **WHEN** the user adds the tab "Prices" with an address on a new site and allows access
- **THEN** the tab opens, pointing is active there, and the step list shows the steps that follow under "Prices"

#### Scenario: Back to the first tab

- **WHEN** the user chooses "Go to Main"
- **THEN** the first tab is shown as it was left and the next step is made there

#### Scenario: Item ended in another tab

- **WHEN** the user ends an item of a repeat while in "Prices"
- **THEN** the way back goes to the tab of the list first

### Requirement: Paths and tabs stand out in the step list

The step list MUST show a condition with all its comparisons, its two paths as separate blocks with their own steps, and the tab of each group of steps. The mark for the next step MUST stand in the open path. Removing a condition MUST name and remove the steps of its paths.

#### Scenario: Removing a condition

- **WHEN** the user removes a condition with three steps in its paths
- **THEN** the panel says that three steps go too, and removes them after a confirmation

### Requirement: Untested paths are named

The test run MUST check the steps of the path it takes and report the other path's steps as skipped. A path that neither the session nor a test run has shown to work MUST be named in the test result and at approval.

#### Scenario: Otherwise not reached

- **WHEN** all items of the test run meet the condition
- **THEN** the test can pass, and the result says that "Otherwise" was not tested

### Requirement: The AI can propose a comparison but not the paths

For a described element the AI MUST be able to propose one comparison, with a value that occurs in the user's words. It MUST NOT add further comparisons, start or end a path, open or change a tab, or choose a destination. An answer that tries MUST be refused without changing the steps.

#### Scenario: Invented limit

- **WHEN** the user writes "only cheap ones" and the AI proposes "less than 1000"
- **THEN** the proposal is refused and the AI may ask the user for the limit

## MODIFIED Requirements

### Requirement: Steps can depend on a text on the page

The user MUST be able to make steps depend on a value on the page, inside and outside a repeat: whether it contains, equals, is larger or less than a given value, or is empty, and the opposite of each. The extension MUST evaluate the condition. The panel MUST show the value it read, the comparison and the result before the user confirms, and the user MUST be able to correct it.

#### Scenario: Condition holds

- **WHEN** the user writes "only if Töö tüüp contains osaline" and the open ad shows "täistööaeg või osaline tööaeg"
- **THEN** the card shows that value, the text "osaline" and that this item matches

#### Scenario: Shown item does not match

- **WHEN** the open ad shows only "täistööaeg"
- **THEN** the card says that this item does not match, and the user can still confirm and show the remaining steps on this item

#### Scenario: Text the user never gave

- **WHEN** the AI proposes a condition on a text that is in none of the user's instructions or answers
- **THEN** the proposal is refused and sent back as the next turn

#### Scenario: No repeat is open

- **WHEN** the user adds a condition while no repeat is open
- **THEN** the condition can be confirmed, and steps left out by it are those of its path, not an item

#### Scenario: Number on the page

- **WHEN** the user picks "1 299,00 €" and chooses "less than" 1500
- **THEN** the card shows that it was read as 1299 and that the condition is met

#### Scenario: Unclear decimal sign

- **WHEN** the user picks "1.299" for a number comparison
- **THEN** the panel asks whether it means 1299 or 1.299 before the condition can be confirmed

### Requirement: The user chooses the file for rows

Before a step that saves rows can be confirmed, the panel MUST ask for its file with these choices: create a new file, choose an existing file, keep it in Downloads, a Google Sheet, or a Google Doc. The first two MUST open the browser's file dialog, with the step's file name already filled in for a new file. The choice MUST be changeable later on the workflow's page.

#### Scenario: New file

- **WHEN** the user creates `cvkeskus.csv` in Documents
- **THEN** the card names that file and the step can be confirmed

#### Scenario: Dialog closed

- **WHEN** the user closes the file dialog without choosing
- **THEN** the panel still asks for the file and nothing is added to the workflow

#### Scenario: Existing file does not fit

- **WHEN** the chosen file has the columns "Name" and "Price" and the step saves "URL"
- **THEN** the panel names the columns that do not match, leaves the file unchanged and asks again

#### Scenario: Google Sheet

- **WHEN** the user picks the Google Sheet "Job ads"
- **THEN** the card names it, shows the row under its column names and says that rows are added when a run has succeeded

### Requirement: Actions that fit the picked element are offered

For a picked element the panel MUST offer the actions that fit it: open or download for a link or button, read for an element with a text, a condition for an element with a text, and going through all result pages for a pager right after a repeat was ended. A chosen action MUST become a proposed step without an AI request, and MUST pass the same approval, checks and confirmation as a step the AI proposes.

#### Scenario: Open a link

- **WHEN** the user picks the link "Billing" and chooses "Open"
- **THEN** the step runs under the usual rules, the panel asks the user to confirm it, and no AI request is sent

#### Scenario: A button that may send data

- **WHEN** the user picks the button "Submit report" and chooses "Open"
- **THEN** nothing runs before the user approves the step

#### Scenario: A form field

- **WHEN** the user picks a search box
- **THEN** no action is offered and the panel asks the user to describe what to do

#### Scenario: Page number after a repeat

- **WHEN** the user ended a repeat and picks "2" in the pager
- **THEN** the panel offers to repeat for all result pages, and choosing it sends no AI request
