# Spec Delta

## ADDED Requirements

### Requirement: A list inside an item can be repeated

While a repeat is open and the session is on an item's page, pointing at an element of another list MUST offer to do the steps for each of its items, as for the first list. The panel MUST show at which level each step stands. A fourth level MUST NOT be offered, and the panel MUST say why.

#### Scenario: Files listed on an ad

- **WHEN** the user is on ad 1 inside a repeat over ads and points at the first file of the ad's file list
- **THEN** the panel offers "Do this for each file (5 found)" and the step list shows the new repeat inside the repeat over ads

#### Scenario: Fourth level

- **WHEN** three repeats are open and the user points at another list
- **THEN** repeating is not offered and the panel says that at most three lists can be inside each other

### Requirement: Each level is ended on its own

"Done with this item" MUST end the innermost open repeat only and bring the session back to that repeat's list. The user MUST then be able to add more steps for the outer item before ending the outer repeat. Result pages MUST be offered for the repeat that was just ended.

#### Scenario: Back to the ad after its files

- **WHEN** the user ends the repeat over files
- **THEN** the session is on ad 1 again, the repeat over ads is still open, and result pages are offered for the files list

### Requirement: Pauses are set on the repeat

The card of a repeat MUST show its pause between items and, with result pages, between pages: "Random (2–6 seconds)" and "Random (5–15 seconds)" when nothing was set. The user MUST be able to set an amount or a range and a unit from seconds to months, and to go back to the default. A change to a confirmed repeat MUST make a new version.

#### Scenario: Pause of 1 to 2 hours

- **WHEN** the user sets "1 to 2 hours" between items
- **THEN** the card shows "Random, 1–2 hours" and the approval of the new version shows the same

#### Scenario: Wrong range

- **WHEN** the user types 10 as the lowest and 5 as the highest amount
- **THEN** the card names the problem and cannot be confirmed

### Requirement: The chosen Sheet is checked when it is chosen

When the user chooses an existing Sheet for a saving step, the panel MUST compare its header with the step's columns. When the Sheet is empty, the panel MUST say that the header will be written. When they differ, it MUST show which columns are missing and which extra ones stay empty, and let the user match them, add the missing columns at the end of the header, or choose another file. The panel MUST also offer "Let the AI suggest the matching", which sends the header names of row 1 and the step's column names to the AI after the user pressed it; the user MUST still confirm the matching it proposes.

#### Scenario: Empty Sheet

- **WHEN** the user chooses a Sheet without any cells
- **THEN** the panel says "The header url, title, price will be written to row 1" and writes it when the step is confirmed

#### Scenario: Sheet with other columns

- **WHEN** the Sheet has "Link", "Name", "Notes" and the step saves "url", "title" and "price"
- **THEN** the panel shows the three differences and the user matches "url" to "Link", "title" to "Name" and adds "price" at the end

#### Scenario: Nothing chosen

- **WHEN** the user closes the card without deciding about a missing column
- **THEN** the step is not confirmed and the Sheet is unchanged

### Requirement: Overwriting is chosen by the user

The saving card MUST say that filled cells are never changed. The user MUST be able to allow overwriting for chosen columns, on the card or by telling the AI. The AI MUST NOT allow it unless the user's instruction names it, and the card MUST show the columns that may be overwritten before it is confirmed.

#### Scenario: User asks for fresh prices

- **WHEN** the user writes "always put the newest price in the price column"
- **THEN** the card shows "May overwrite: price" and the user confirms it

#### Scenario: AI is not asked

- **WHEN** the user writes "save title and price"
- **THEN** no column may be overwritten

### Requirement: The card says when cells are written

The saving card and the approval MUST say that values go to the Sheet while the run goes on, that what was written stays when a run fails or is stopped, and that test runs and building write nothing.

#### Scenario: Card for a Sheet

- **WHEN** the user opens the saving card with a Google Sheet as destination
- **THEN** the card says "Values are written while the run goes on. What was written stays if the run stops. Test runs write nothing."

### Requirement: The pager is not kept as a step

After result pages were set for a repeat, a click on a control of the same pager MUST NOT be kept as a step of its own. The panel MUST say that result pages already go there.

#### Scenario: User clicks "2" after setting result pages

- **WHEN** result pages are set and the user points at "2" in the pager and chooses to open it
- **THEN** no step is added and the panel says "The repeat already goes through the result pages"

### Requirement: The AI may suggest the column matching on request

The panel MUST NOT send a Sheet's header names to the AI unless the user pressed "Let the AI suggest the matching". The proposed matching MUST be shown as a normal editable matching and MUST NOT be applied before the user confirms.

#### Scenario: Suggestion shown

- **WHEN** the user presses the button for a Sheet with "Link", "Name", "Notes" and the step saves "url", "title" and "price"
- **THEN** the card shows url→Link and title→Name proposed, "price" as missing, and nothing is written until the user confirms
