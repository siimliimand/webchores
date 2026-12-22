# Spec Delta

## ADDED Requirements

### Requirement: One sentence starts a session

The start screen MUST ask only what the user wants done, in their own words. It MUST NOT ask for a name, an AI or a key. The name MUST be suggested from the sentence and be changeable later. The screen MUST name the site the session will work on.

#### Scenario: Start

- **WHEN** the user opens an invoices page, writes "download the newest invoice" and starts
- **THEN** a session starts on that page and the AI works on the first step

#### Scenario: Site that is not allowed yet

- **WHEN** Chrome hides the address of the current tab because the user has not allowed its site and has not clicked the icon there
- **THEN** the screen asks for a click on the WebChores icon, and after that click names the site; it MUST NOT ask the user to type an address

#### Scenario: Page that cannot be used

- **WHEN** the current tab shows a Chrome page or an empty tab
- **THEN** the screen asks the user to open the page where the job starts, and the session cannot be started

### Requirement: The AI proposes the next step by itself

After the start and after every confirmed step, the AI MUST propose the next step from the user's sentence, the confirmed steps and the page as it is now, without a click by the user. It MUST propose one step at a time.

#### Scenario: Second step

- **WHEN** the user confirms the step that opens "Billing"
- **THEN** the panel shows that the AI is working and then a proposal for an element on the Billing page

#### Scenario: Page still loading

- **WHEN** the list on the page appears only after the last step was confirmed
- **THEN** the request for the next step carries an outline that includes the list

### Requirement: Every step is one question

For each proposed step the panel MUST show one sentence that says what will be done, with its element marked on the page, and ask whether it is right, with "Yes" and "No". A step that presses or opens something MUST NOT run before "Yes". A step that reads MUST show the value it read in the question. The sentence MUST NOT contain ids, locators or step type names.

#### Scenario: Open a page

- **WHEN** the AI proposes a click on the link "March invoice"
- **THEN** the link is marked, the panel asks "I will open “March invoice”. Is this right?", and nothing is clicked yet

#### Scenario: Read a value

- **WHEN** the AI proposes to read the price
- **THEN** the question shows the price that was read on this page

#### Scenario: Yes

- **WHEN** the user answers "Yes" and the step's checks pass
- **THEN** the step is kept without a second question and the AI goes on

### Requirement: A wrong step is corrected with words, pointing or both

After "No" the panel MUST let the user write what is wrong or how it should be, point at an element, or do both, and send with one button. One of the two MUST be enough. When the user pointed at an element, the next proposal MUST use it.

#### Scenario: Words only

- **WHEN** the user answers "No" and writes "not this one, the one for March"
- **THEN** the next proposal is about another element and takes the words into account

#### Scenario: Pointing only

- **WHEN** the user answers "No", points at "Download PDF" and sends without words
- **THEN** the next proposal is a step on "Download PDF"

#### Scenario: Both

- **WHEN** the user points at a price and writes "read this, not the old price"
- **THEN** the next proposal reads the value the user pointed at

#### Scenario: Element of an earlier page

- **WHEN** the user pointed at an element two turns ago
- **THEN** the turn names that element by its text and does not demand a step on its old id

#### Scenario: AI ignores the element

- **WHEN** the user pointed at an element and the AI answers with another one
- **THEN** that proposal is not shown and is sent back as the next turn

### Requirement: A refused step is not proposed again

A step the user answered with "No" MUST NOT be shown again for the same page and element, unless the user pointed at that element.

#### Scenario: Same step again

- **WHEN** the user refused a click on "Reports" and the AI proposes it again
- **THEN** it is not shown, and the AI is asked for another step or for help

### Requirement: A stuck AI asks for help

When the AI says it does not know how to go on, or gives two answers in a row that cannot be used, the panel MUST say in plain words what it was looking for and ask the user to point, to write, or both. It MUST NOT show an error, and all confirmed steps MUST be kept.

#### Scenario: Element not found

- **WHEN** the AI looks for the invoices and finds no such link in the page
- **THEN** the panel says "I can't find your invoices. Show me where they are, or tell me what to do."

#### Scenario: Two unusable answers

- **WHEN** two answers in a row name elements that are not on the page
- **THEN** no third request is sent before the user helps

#### Scenario: Corrected twice

- **WHEN** the user has answered "No" twice for the same step
- **THEN** the panel suggests pointing at the element

### Requirement: The user can take over at any time

Every card of a session MUST offer to show the next step instead. The user MUST then be able to point and write as after "No". After that step is confirmed the AI MUST go on from there.

#### Scenario: Cookie banner in the way

- **WHEN** the user stops the AI, closes a banner by hand and lets the AI go on
- **THEN** the click reached the page, no step was added, and the next proposal uses the page as it is now

### Requirement: The AI recognises a repeated job

When the user's sentence or the page means that the same is to be done for every item of a list, the AI MUST propose it without being told about the list. The extension MUST find the similar items itself, mark them on the page and show their number. The AI MUST NOT receive the names of the items beyond what the masked outline holds.

#### Scenario: Plural in the sentence

- **WHEN** the user wrote "save the salary of all job ads" on a page with 30 ads
- **THEN** all 30 ads are marked and the panel asks "I will open each of these 30 ads, one after the other. Is this right?"

#### Scenario: Only one was meant

- **WHEN** the user chooses "Only this one" on that question
- **THEN** the step is kept for one ad and no repeat starts

#### Scenario: Items not found

- **WHEN** the AI proposes a repeat and the extension finds no similar items
- **THEN** the proposal is sent back, and after a second failure the user is asked to point at two of the items

#### Scenario: List inside an item

- **WHEN** an opened ad has a list of files and the user wants all files
- **THEN** the AI proposes a repeat over the files inside the repeat over the ads

### Requirement: The AI looks at other items before it asks about wording

When the job depends on what a field of an opened item says, the AI MUST be able to look at other items of the list. Looking MUST NOT add or change a step, MUST press nothing but the items themselves, and MUST end on the item shown before. A question to the user right after such a field was read MUST be sent back once with the request to look first.

#### Scenario: Two languages

- **WHEN** the user wants full-time jobs only, the first ad says "Töö tüüp: täistööaeg" and some other ads say "Job type: Full-time"
- **THEN** the AI is told that the field is missing on those ads and which captions they have, and names "Job type" as the same field

#### Scenario: The user shows an example

- **WHEN** a repeat is open, the user goes back to the list by hand and points at an English ad
- **THEN** pointing works without another question, that ad is looked at, no step for it is added, and the first item is shown again

#### Scenario: AI asks for the words

- **WHEN** the AI read the job type and asks the user which words mean full-time
- **THEN** the question is not shown and the AI is told to look at other items

### Requirement: The user ticks what counts

The AI MUST be able to propose that only items whose field says one of several texts are done, naming every caption of that field. The panel MUST show all texts that were found with their counts, the proposed ones ticked, and use the user's ticks. A text that was not found MUST be refused. An item without the field MUST be left out.

#### Scenario: Full-time in two languages

- **WHEN** the texts found are "täistööaeg", "osaline tööaeg" and "Full-time" and the AI proposes the first and the last
- **THEN** the panel shows three texts with two ticked, and after "Yes" one step reads the field under either caption and the job goes on when one of the two texts is there

#### Scenario: Nothing ticked

- **WHEN** the user takes away every tick and answers "Yes"
- **THEN** nothing is added and the panel asks for at least one

### Requirement: A repeat is tried before it ends

Before the AI's proposal to end a repeat that opens items is shown, its steps MUST be tried on up to three other items. A step that works on none of them MUST be sent back to the AI, which MUST be able to propose taking it out. When no step filters the items, the AI MUST be told so once, and the question MUST say that no item is left out.

#### Scenario: Step of one item

- **WHEN** a step of the repeat presses "Software Engineer (Python)", which only one ad has
- **THEN** the end of the repeat is not proposed to the user before the AI was told that this step fails on the other ads

#### Scenario: Taking a step out

- **WHEN** the AI proposes to take step 5 out and later steps depend on it
- **THEN** the panel says that the later steps go too, and nothing changes before "Yes"

### Requirement: The AI says when it is finished

When everything in the user's sentence is covered, the AI MUST say so, and the panel MUST show the whole job as a short list in plain words and ask whether something is missing. The test run MUST start only after the user agrees.

#### Scenario: Nothing missing

- **WHEN** the panel shows three steps and the user chooses "That's everything"
- **THEN** the test run starts

#### Scenario: Something missing

- **WHEN** the user writes "I also need the town"
- **THEN** the session goes on and the AI proposes a step for the town

### Requirement: The last step can be undone from the next question

While the next step is proposed, the panel MUST show in one line what the last step did and offer to undo it. Undoing MUST return to the page before that step and ask for a correction.

#### Scenario: Wrong page opened

- **WHEN** the step opened "Archive" instead of "Invoices" and the user undoes it
- **THEN** the step is gone, the earlier page is shown and the user can write or point

### Requirement: Our AI is used without a choice

A session MUST use the hosted AI unless the user has chosen an own key in Settings. Keys MUST be added and chosen only in Settings under "Advanced". When hosted AI cannot be used because of a limit or the plan, the panel MUST say why in plain words and offer the upgrade and the own key.

#### Scenario: New user

- **WHEN** a user who never opened Settings starts a session
- **THEN** no AI, key or model is mentioned

#### Scenario: Own key chosen

- **WHEN** the user chose an own key in Settings
- **THEN** every session and repair uses it until the choice is changed

### Requirement: The account is connected before building starts

When hosted AI is used and the computer is not connected to an account, the panel MUST say before the session starts that the free first workflow needs a free account, and offer to create or connect it. The user's sentence MUST be kept, and the session MUST start by itself once the account is connected.

#### Scenario: No account

- **WHEN** a new user writes a sentence and presses start
- **THEN** the panel offers "Create a free account", and no AI request is sent and no plan is mentioned

#### Scenario: Back from the web page

- **WHEN** the account was connected on the web page
- **THEN** the session starts with the sentence the user wrote before

#### Scenario: Email not verified

- **WHEN** the account's email is not verified yet
- **THEN** the panel says that the link in the email must be opened first, and goes on when that was done

### Requirement: Technical details stay out of the way

During a session, request texts, counts of AI turns, costs and the list of data sent MUST be shown only after the user opens "Details". The number of remaining turns MUST be named by itself only when 10 or fewer are left.

#### Scenario: Ordinary session

- **WHEN** the third step is proposed
- **THEN** the panel shows no cost, no number of turns and no request text

## MODIFIED Requirements

### Requirement: A guided session builds the workflow on the live page

The user MUST be able to start a guided session from the side panel on the page where the job begins, by saying what they want done. The session MUST build the workflow one confirmed step at a time and MUST end with a draft version, never with steps that were not run in the session. Starting MUST send the first AI request only after the user was told that the page's text goes to the AI.

#### Scenario: Session started on the start page

- **WHEN** the user opens the panel on a portal's home page, says what they want and starts
- **THEN** a guided session starts with that page's URL as the start URL and the AI proposes the first step

#### Scenario: Draft holds only confirmed steps

- **WHEN** a session ends after five proposals of which the user rejected one
- **THEN** the draft version contains the four confirmed steps and not the rejected one

### Requirement: The AI proposes one step at a time by outline id

Each model turn MUST contain exactly one of: one proposed step or condition, the end of a repeat, going back to the page before, a look at other items, a check on the texts found there, taking a confirmed step out, result pages, what to save, at most three questions, a request to see more of the page, a request for help, or the statement that the job is finished. The step's type MUST be in the step vocabulary and its target MUST be an id of the latest outline. Any other answer MUST be refused and sent back as the next turn.

#### Scenario: Unknown id

- **WHEN** the model proposes a click on "e999" and the latest outline has no such id
- **THEN** nothing runs and the next turn names the unknown id

#### Scenario: Looking at another item

- **WHEN** a step opened an item, and the model answers that it wants to go back
- **THEN** the panel asks, and on "Yes" shows the page before and takes the step that opened the item out of the workflow

#### Scenario: The user went back by hand

- **WHEN** the user goes back with the browser from the page the last step opened, and then answers a question or lets the AI go on
- **THEN** the next turn holds the outline of the page shown now, and no step is proposed until the step that opened the other page is taken out

#### Scenario: Opening an item from rows that are read

- **WHEN** a repeat that reads in the rows of a list is open and the model proposes to open an item
- **THEN** the proposal is sent back and the model is told to end that repeat first

#### Scenario: Selector instead of id

- **WHEN** the model answers with a CSS selector as the target
- **THEN** the answer is refused and the next turn says targets are outline ids

### Requirement: Steps that may send data run only after approval

A proposed step MUST run only after the user answered "Yes" to it. Reading a value for the question and waiting MUST be possible before. A step that sent data unexpectedly MUST hold the session for the effect question.

#### Scenario: Search button

- **WHEN** the model proposes clicking a "Search" button inside a form
- **THEN** the panel asks for approval and the click happens only after the user approves

#### Scenario: Link that posts data

- **WHEN** a click on a navigation link made the page send data
- **THEN** the session stops at that step and asks whether it changed anything on the site

### Requirement: The product checks each step before the user confirms

After a step runs, the extension MUST check, without a model call, that its expected result is met, that a locator matches only the acted-on element, and that no effect question is open. When all pass, the step MUST be kept on the user's "Yes". When one fails, the panel MUST show what happened in one line and ask the user whether it worked, or for a correction.

#### Scenario: Expected heading missing

- **WHEN** a click runs and the expected "Monthly reports" heading does not appear
- **THEN** the panel says what the page shows now and asks "Did this work?"

#### Scenario: Checks pass

- **WHEN** all three checks pass
- **THEN** the step is kept and its one-line result is shown above the next question

#### Scenario: Element cannot be found again

- **WHEN** no locator matches only the acted-on element
- **THEN** the step cannot be kept, and the user is asked to point at the element

### Requirement: Repeating for every item is the user's choice

When a proposed step is on one of several similar items, its question MUST say whether it is meant for only that item or for every item, with the number of items, and MUST let the user choose the other. The AI's proposal MUST be the preselection. Every item MUST NOT be possible when the step would press a clear payment button in one of them, or inside three open repeats.

#### Scenario: Plain instruction on a list

- **WHEN** the user wrote "open the first invoice" on a list of 12 invoices
- **THEN** the question is about this invoice, and "All 12 items" can be chosen

#### Scenario: Instruction names every item

- **WHEN** the user writes "download the PDF of every invoice"
- **THEN** the question is about every invoice and the user can still choose only this one

#### Scenario: A list with a payment button

- **WHEN** the step would press the similar buttons and one of them is "Pay now"
- **THEN** only this one is possible

#### Scenario: Chosen while pointing

- **WHEN** the user pointed at two of 12 invoices
- **THEN** the question is about all 12 and offers only this one as the other choice

### Requirement: An open repeat is shown and ended by the user

While steps are being repeated for every item of a list, the panel MUST say so with the number of items. When the AI finds that nothing more is to be done on the item, it MUST propose to end the part that repeats, and it MUST end only after "Yes". The user MUST be able to end it without the AI. Ending MUST return to the list.

#### Scenario: Done with the item

- **WHEN** the steps for one ad cover the user's sentence
- **THEN** the panel asks "That is everything for one ad. I will do the same for the other 29. Is this right?"

#### Scenario: More to do on the item

- **WHEN** the user answers "No" and writes "also read the town"
- **THEN** the repeat stays open, the ad stays shown and the AI proposes to read the town

#### Scenario: The list is gone

- **WHEN** the list is not on its page when its address is opened again
- **THEN** the repeat stays open and the panel says the list could not be found again

### Requirement: A repeat can continue on the next result pages

After a repeat was ended on a page with a pager, the AI MUST propose to go on to the next result pages without being told about them. The session MUST open the next page once and find the list there before it asks. The question MUST show the number of items found there and the most pages a run opens. The user MUST be able to choose only this page.

#### Scenario: Pager with numbers only

- **WHEN** a repeat ends on a list whose pager shows 1, 2, 3 … 41
- **THEN** page 2 opens, its items are counted, and the panel asks "There are more pages. Shall I do them all?"

#### Scenario: The sentence limits it

- **WHEN** the user wrote "only the first page"
- **THEN** result pages are not proposed

#### Scenario: List not found on the next page

- **WHEN** the next page opens but the list is not recognised there
- **THEN** result pages cannot be confirmed, the panel says why, and the repeat for the first page is kept

#### Scenario: Address does not change

- **WHEN** going to the next page leaves the address as it was
- **THEN** the panel says that this kind of list is not supported and the repeat for the first page is kept

### Requirement: Saving is offered when there is something to save

When the user's sentence or a correction asks for values to be kept, the AI MUST propose what to save once those values were read, and the panel MUST then ask where, on the saving card with those values ticked. The AI MUST NOT choose or create a file. A kind of file named by the user MUST be preselected. "Save data" MUST also stay available to the user without an AI request whenever a value was read or a repeat is open.

#### Scenario: Values wanted

- **WHEN** the user wrote "save title and salary of every ad" and both were read on the first ad
- **THEN** the panel asks "Where should I save title and salary?" and offers the places to choose from

#### Scenario: Google Sheet named

- **WHEN** the user wrote "put them in my Google Sheet"
- **THEN** the existing Google Sheet is preselected, and the user still picks the file

#### Scenario: Address of each item

- **WHEN** the saving card is opened for the items of a repeat for the first time
- **THEN** the item's address is ticked as well

#### Scenario: Google is not available

- **WHEN** the user named a Google Sheet and this version cannot use one
- **THEN** the card says so and offers the CSV file

#### Scenario: Only a file is wanted

- **WHEN** the user's sentence is "download the newest invoice"
- **THEN** no saving of values is proposed

#### Scenario: Read but not wanted

- **WHEN** a value was read only to compare it
- **THEN** it is not ticked on the card

#### Scenario: Open repeat with only a condition

- **WHEN** a repeat is open and its steps open the item and check a condition, and no value was read
- **THEN** "Save data" is available, with the note that only the address and the date can be saved so far

### Requirement: A picked element can be described in words

When the user points at an element, they MUST be able to add words but MUST NOT have to. The AI MUST get the element, the words if there are any, and whether a group was chosen, and MUST answer with a step on it or a question. The panel MUST NOT offer ready-made actions that make a step without the AI.

#### Scenario: Group with a description

- **WHEN** the user points at two of 30 ads and writes "open each and check Töö tüüp"
- **THEN** the AI's next proposal opens every ad, without asking whether all are meant

#### Scenario: AI drops the group

- **WHEN** the AI answers a chosen group with a step for only one item
- **THEN** the proposal is refused and sent back as the next turn

#### Scenario: Link picked

- **WHEN** the user points at the link "Billing" without words
- **THEN** the AI proposes what to do with it from the user's sentence

### Requirement: The AI can propose a comparison but not the paths

The AI MUST be able to propose one comparison, with a value that occurs in the user's words. While a condition is open and no step follows it, the AI MUST be able to add a comparison to that condition when the user asks for both. It MUST NOT start or end a path, open or change a named tab, or choose a destination. An answer that tries MUST be refused without changing the steps.

#### Scenario: Limit in the sentence

- **WHEN** the user wrote "only ads with a salary over 1500"
- **THEN** the AI proposes to go on only when the salary is more than 1500

#### Scenario: Invented limit

- **WHEN** the user writes "only cheap ones" and the AI proposes "less than 1000"
- **THEN** the proposal is refused and the AI may ask the user for the limit

#### Scenario: Second comparison

- **WHEN** a condition on the price is open and the user also asked for ads in Tartu
- **THEN** the proposed comparison is added to the same condition

#### Scenario: Nothing to add to

- **WHEN** the AI proposes a further comparison and a step already follows the condition
- **THEN** the proposal is refused and sent back as the next turn

### Requirement: The current step can be cancelled

While a step is open, every card MUST offer to stop it, also while the AI is working. Stopping MUST keep all confirmed steps, add nothing, send no AI request, and let the user point, write or let the AI go on. An answer that arrives later MUST be ignored. While an action is being carried out on the page, the button MUST wait until it has ended.

#### Scenario: Cancelled before describing

- **WHEN** the user picked an element and cancels
- **THEN** the element is no longer picked and the next click picks a new one

#### Scenario: Cancelled while the AI works

- **WHEN** the user cancels while a request is being answered and then describes another element
- **THEN** the late answer changes nothing, and the new description is answered

#### Scenario: Cancelled after the step ran

- **WHEN** a click opened another page and the user cancels when asked whether it worked
- **THEN** the step is not added, and the panel says that the page has changed and offers to go back

#### Scenario: Cancelled at the effect question

- **WHEN** the panel asks whether the step changed something and the user cancels
- **THEN** the step is not added and the session waits for the user

### Requirement: A session ends only when its goal checks pass

Only the user MUST be able to end the building part of a session. The session MUST accept this only when its goal checks pass: a downloaded file of the expected type, a row saved to a file, or the expected values extracted. A refusal MUST tell the user in plain words what is missing and keep the session open. A statement by the AI that the job is finished MUST NOT be shown when these checks fail; it MUST be sent back with what is missing.

#### Scenario: Ended too early

- **WHEN** the user chooses "That's everything" but no confirmed step downloads a file, saves a row or reads a value
- **THEN** the panel says that the workflow does not save or read anything yet and asks what should be kept

#### Scenario: AI says it is finished

- **WHEN** the model states that the job is finished and the goal checks pass
- **THEN** the panel asks the user whether something is missing, and no test run starts before the answer

#### Scenario: AI is finished too early

- **WHEN** the model states that the job is finished and values the user wanted were read but not saved
- **THEN** the next turn says so and the AI proposes to save them

#### Scenario: Rows are the result

- **WHEN** the workflow's only result is a row with the ad's address for each matching ad
- **THEN** "That's everything" is accepted

### Requirement: The product asks the standing questions

The answers to the two standing questions MUST be set without asking: stop and ask the user, for nothing found and for several matches. The approval screen MUST say in plain words what happens in these cases, and the user MUST be able to change both later on the workflow's page. Questions from the model MUST be limited to three per turn.

#### Scenario: Start screen

- **WHEN** the user starts a new guided session
- **THEN** neither standing question is asked before the first step

#### Scenario: End of building

- **WHEN** the user agrees that nothing is missing
- **THEN** the test run starts without another question, and approval says "If I find nothing, I stop and ask you"

#### Scenario: Model asks five questions

- **WHEN** a model answer contains five questions
- **THEN** no question from that answer is shown, and the next turn tells the model that only three are allowed

### Requirement: A cold replay closes the session

After the user ended the building part, the draft MUST be replayed from the start URL in a new tab through the readiness self-test, compared with the session's step log. Because the replay does only a few items, a step that a condition went past on every one of them MUST be reported as skipped and MUST NOT fail the replay. After a failure the user MUST be able to test again or to fix the failing step: the session then returns to just before that step, and the AI proposes it again with the reason of the failure.

#### Scenario: Replay depends on session state

- **WHEN** the cold replay fails because a filter set during the session is not in the draft
- **THEN** the panel says in plain words which step did not work and offers "Fix it"

#### Scenario: Step shown again

- **WHEN** the user chooses "Fix it"
- **THEN** the steps before it stay, it and the later ones are removed after being named, and the next question is about that step

#### Scenario: No tested item meets the condition

- **WHEN** the replay does three ads and none of them meets the condition before "Save a row"
- **THEN** "Save a row" is reported as skipped with that reason, and the replay passes

#### Scenario: Repeat over result pages

- **WHEN** the confirmed steps include going on to the next result page
- **THEN** the replay does not look for that click as a separate step

## REMOVED Requirements

### Requirement: Every step starts with an element the user pointed at

**Reason**: Finding elements is the work that made people give up. The fault it prevented, steps on wrong elements, is prevented by asking before anything runs.
**Migration**: Pointing stays as the correction and the help for a stuck AI.

### Requirement: The session asks for the next element by itself

**Reason**: The AI proposes the next step; pointing is on only when the user corrects, helps or takes over.
**Migration**: Replaced by "The AI proposes the next step by itself" and "The user can take over at any time".

### Requirement: One description gives at most one step

**Reason**: The sentence describes the whole job. One step at a time is kept by "The AI proposes the next step by itself".
**Migration**: None needed.

### Requirement: The AI does not steer the session

**Reason**: The AI now leads. What it may not do without "Yes" is said by the requirements on steps, repeats, result pages and saving.
**Migration**: The user's own buttons for ending a repeat and for saving stay.

### Requirement: The user leads the session one instruction at a time

**Reason**: Replaced by the AI leading and the user confirming.
**Migration**: A user who prefers to lead can take over at every step.

### Requirement: The user chooses one element or the group while pointing

**Reason**: The choice moved into the question about the step, so it is made once.
**Migration**: Replaced by "The AI recognises a repeated job" and the changed "Repeating for every item is the user's choice".
