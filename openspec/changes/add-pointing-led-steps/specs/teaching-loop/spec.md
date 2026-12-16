# Spec Delta

## ADDED Requirements

### Requirement: Every step starts with an element the user pointed at

A step that acts on, reads or checks the page MUST be made from an element the user pointed at for that step, the first step included. The panel MUST NOT offer a way to ask for such a step without one. Saving a row, ending a repeat and trying a repeat act on no element and MUST stay available as the user's own buttons.

#### Scenario: First step

- **WHEN** the user starts a session
- **THEN** the page is ready for pointing and no text about the first step is asked for

#### Scenario: Words without an element

- **WHEN** nothing has been pointed at for the next step
- **THEN** the panel shows no field for describing the step

### Requirement: The session asks for the next element by itself

After a step is confirmed, and when a session waits for the next step, pointing MUST be active without a click in the panel. The user MUST be able to pause it, so that clicks reach the page, and to resume it. No AI request MUST be sent while the session waits. The page MUST still scroll while pointing is on, and a larger or smaller area around the picked element MUST be choosable in the panel.

#### Scenario: After a confirmed step

- **WHEN** the user confirms that an ad was opened
- **THEN** the next click on the ad's page picks an element

#### Scenario: Closing a cookie banner

- **WHEN** the user pauses pointing, closes a banner and resumes
- **THEN** the click on the banner reached the page, and no step was added

### Requirement: One description gives at most one step

When the user describes a picked element, the AI's answer MUST lead to at most one confirmed step, on that element. After it is confirmed the session MUST wait for the user's next element, also when the words describe more. A step on another element MUST be refused and sent back as the next turn.

#### Scenario: Words that describe three steps

- **WHEN** the user points at an ad and writes "open it, read Töö tüüp and go back"
- **THEN** one step opens the ad, and after it is confirmed the panel asks for the next element

#### Scenario: AI chooses another element

- **WHEN** the AI proposes a click on an element other than the picked one
- **THEN** nothing runs and the next turn says which element the step must use

### Requirement: The AI does not steer the session

The AI MUST NOT go back, start or end a repeat the user did not choose, save rows, or add result pages. An answer that tries MUST be refused without changing the page or the steps.

#### Scenario: Going back too early

- **WHEN** an ad was opened for every item and the AI answers with going back to the list
- **THEN** the ad stays open, the repeat stays open and no step is added

### Requirement: The steps are listed as the workflow will run them

The panel MUST number the confirmed steps and show for each what it does and a short name of its element. Steps done for each item MUST stand together in one block that names the number of items and, when chosen, that it goes on to the next result pages. Returning to the list MUST be shown as the end of that block. The list MUST mark where the next step will be added.

#### Scenario: A repeat with result pages

- **WHEN** the user opened one of 30 ads for every item, read two values, saved a row, ended the repeat and added the next pages
- **THEN** one block for 30 items on every result page holds four numbered steps and ends with going back to the list

#### Scenario: Long name

- **WHEN** an ad's link text has 200 characters
- **THEN** its step takes at most two lines, and the full text can be shown

#### Scenario: Repeat still open

- **WHEN** the repeat is not ended
- **THEN** the mark for the next step stands inside the block

### Requirement: Removing the way back opens the item again

When the user removes the step that ended a repeat, the session MUST open the item the repeat was built on again, so that the next step is made there. When that fails, the panel MUST say so and tell the user to open the item.

#### Scenario: Ended too early

- **WHEN** the user removes "Back to the list" from a repeat over ads
- **THEN** the first ad's page is shown, the repeat is open, and no second opening step is needed

### Requirement: A repeat needs something to repeat

A repeat that only opens its items MUST NOT be ended. The panel MUST say that a step on the item is missing.

#### Scenario: Nothing done on the item

- **WHEN** the user opened an ad for every item and chooses "Done with this item"
- **THEN** the repeat stays open, the ad stays shown and the panel asks for a step on it

### Requirement: A row uses values from its own repeat

A saved row MUST take its values only from steps inside the same repeat, and from the item's address. When the repeat reads nothing, the panel MUST offer only the address and say that other values must be read first.

#### Scenario: Value read in an earlier repeat

- **WHEN** "job_title" was read in an earlier repeat and the user saves a row in a later one
- **THEN** "job_title" is not a column of that row

### Requirement: A condition the shown item does not meet is pointed out

When a condition does not hold for the shown item, its card MUST warn before it can be confirmed, show the text that was read there on the device, and offer to point at another place. Confirming MUST stay possible. The text that was read MUST NOT be sent to the AI.

#### Scenario: Wrong area

- **WHEN** the user points at the job description, asks for "Brutopalk" and the word stands only in the Info box
- **THEN** the card warns that this item would be left out, and offers to point again

#### Scenario: The item really does not match

- **WHEN** the shown ad is meant to be left out
- **THEN** the user can keep the condition

## MODIFIED Requirements

### Requirement: A guided session builds the workflow on the live page

The user MUST be able to start a guided session from the side panel on the page where the job begins, by giving the workflow a name. A description of the finished workflow MUST be optional. The session MUST build the workflow one confirmed step at a time and MUST end with a draft version, never with steps that were not run in the session. Starting MUST NOT send an AI request.

#### Scenario: Session started on the start page

- **WHEN** the user opens the panel on a portal's home page, names the workflow and starts
- **THEN** a guided session starts with that page's URL as the start URL and waits for the first element

#### Scenario: Draft holds only confirmed steps

- **WHEN** a session ends after five proposals of which the user rejected one
- **THEN** the draft version contains the four confirmed steps and not the rejected one

### Requirement: The user leads the session one instruction at a time

After a step is finished, a guided session MUST wait for the user to point at the next element, end a repeat, save a row or finish. While it waits, it MUST NOT send any AI request or run any step. The next step MUST be made on the page as it is when the user points.

#### Scenario: Waiting after a finished step

- **WHEN** the step that opens Billing is confirmed
- **THEN** the panel asks for the next element and no AI request is sent

#### Scenario: Page changed while waiting

- **WHEN** the list on the page finished loading after the last step and the user then describes an element
- **THEN** the request carries an outline that includes the loaded list

### Requirement: The AI proposes one step at a time by outline id

Each model turn MUST contain exactly one of: one proposed step or condition on the picked element, at most three questions, a request to see more of the page, or the statement that nothing needs to be done. The step's type MUST be in the step vocabulary and its target MUST be the picked element's id. Any other answer MUST be refused and sent back as the next turn.

#### Scenario: Unknown id

- **WHEN** the model proposes a click on "e999" and the latest outline has no such id
- **THEN** nothing runs and the next turn names the unknown id

#### Scenario: Selector instead of id

- **WHEN** the model answers with a CSS selector as the target
- **THEN** the answer is refused and the next turn says targets are outline ids

### Requirement: Actions that fit the picked element are offered

For a picked element the panel MUST offer the actions that fit it: open or download for a link or button, read for an element with a text, a condition for an element with a text inside a repeat, and going through all result pages for a pager right after a repeat was ended. A chosen action MUST become a proposed step without an AI request, and MUST pass the same approval, checks and confirmation as a step the AI proposes.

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

### Requirement: The steps for an item can be tried on others

While the session waits, the user MUST be able to try a repeat's steps on other items, whether it is open or ended. The extension MUST try up to 3 items, and up to 10 when both results of a condition have not been seen. The panel MUST show each item's name, values, match and any failed step. Trying MUST NOT download, save rows, add a step or send an AI request, and MUST return to the page shown before.

#### Scenario: A matching item is found

- **WHEN** the shown ad does not contain "osaline" and the sixth tried ad does
- **THEN** trying ends there and the panel shows five items that do not match and one that does

#### Scenario: A step fails on another item

- **WHEN** the field is missing on the second item tried
- **THEN** the panel names that item and the step, and an open repeat stays open

#### Scenario: No match at all

- **WHEN** none of 10 tried items meets the condition
- **THEN** the panel says so and shows the values that were read

#### Scenario: Repeat already ended

- **WHEN** the user tries a repeat that was ended
- **THEN** its items are tried from its list, the steps stay as they are, and the page from before is shown again

### Requirement: Loose ends are named before the session ends

When the user ends the building part, the panel MUST name every value read but neither saved nor used, every repeat not ended, and every repeat not tried. Each named repeat MUST have the button that settles it: end it or try it. The user MUST be able to continue anyway, and no AI request MUST be sent.

#### Scenario: Read but not saved

- **WHEN** a step reads "Töö aeg" and no condition or row uses it
- **THEN** the panel names "Töö aeg" and offers to go back or continue

#### Scenario: Ended repeat not tried

- **WHEN** an ended repeat was not tried
- **THEN** the notice itself offers to try it, and after trying the repeat is not named again

#### Scenario: Nothing loose

- **WHEN** every value is used and the repeat was ended and tried
- **THEN** the session goes on without this question

### Requirement: A cold replay closes the session

After the user ended the building part and the standing questions are answered, the draft MUST be replayed from the start URL in a new tab through the readiness self-test, compared with the session's step log. Because the replay does only a few items, a step that a condition went past on every one of them MUST be reported as skipped and MUST NOT fail the replay. After a failure the user MUST be able to test again or to show the failing step again: the session then returns to just before that step, names it and waits for its element.

#### Scenario: Replay depends on session state

- **WHEN** the cold replay fails because a filter set during the session is not in the draft
- **THEN** the panel names the failing step and check and offers to show it again

#### Scenario: Step shown again

- **WHEN** the user chooses to show the failing step again
- **THEN** the steps before it stay, it and the later ones are removed after being named, pointing is active, and no AI request is sent

#### Scenario: No tested item meets the condition

- **WHEN** the replay does three ads and none of them meets the condition before "Save a row"
- **THEN** "Save a row" is reported as skipped with that reason, and the replay passes

#### Scenario: Repeat over result pages

- **WHEN** the confirmed steps include going on to the next result page
- **THEN** the replay does not look for that click as a separate step

## REMOVED Requirements

### Requirement: One instruction may take several confirmed steps

**Reason**: The AI chose the elements of the later steps by itself; that is where the steps went wrong.
**Migration**: Each step is pointed at. Replaced by "One description gives at most one step".

### Requirement: The AI suggests a step only when asked

**Reason**: A suggested step is one the user did not point at.
**Migration**: None needed. The optional description of the finished workflow stays as background for the AI.
