# Spec Delta

## ADDED Requirements

### Requirement: The AI carries out its steps by itself

In AI-led building, a step the AI chooses MUST run without a question. A step whose checks pass MUST be kept and the next one asked for. Items of a list, result pages and the end of a repeat MUST be decided the same way. The panel MUST show each thing done, in plain words, as it happens.

#### Scenario: A click

- **WHEN** the AI chooses the link "March invoice"
- **THEN** it is clicked, the panel says "I opened “March invoice”", and no "Yes" is asked

#### Scenario: A form

- **WHEN** the job needs a search and the AI types the user's word and presses "Search"
- **THEN** both happen without a question

#### Scenario: What still needs the user

- **WHEN** the next thing needs a file to save into, access to another site, or a Chrome permission
- **THEN** the panel asks the user for it and the AI waits

### Requirement: Stop halts the AI at once

While the AI thinks, waits or acts, the panel MUST show "Stop". After it is pressed, no further action on a page and no further AI request MUST start, and an answer that arrives later MUST be ignored. Confirmed steps MUST be kept. The panel MUST name the last thing that was done and MUST NOT say that it was undone.

#### Scenario: While looking at other items

- **WHEN** the user presses "Stop" while the AI opens items one after the other
- **THEN** no further item is opened and the confirmed steps are unchanged

#### Scenario: While waiting for a page

- **WHEN** the extension waits for an element and the user presses "Stop"
- **THEN** the wait ends and nothing is pressed when the element appears

#### Scenario: After stopping

- **WHEN** the AI was stopped
- **THEN** the user can write, point, take steps back or let the AI go on

### Requirement: The user can take a step back

The panel MUST offer to remove the last kept step at any time. Removing it MUST change only the workflow and the page shown, and MUST say when the step may have changed something on the site.

#### Scenario: Wrong page

- **WHEN** the AI opened "Archive" and the user takes the step back
- **THEN** the step is gone and the earlier page is shown

### Requirement: The AI is told what happened

After each action the AI MUST be told what changed: whether the address changed, whether a panel or dialog appeared, how long the page took, and when nothing changed. After a failure it MUST be told which part failed and why.

#### Scenario: Preview over the list

- **WHEN** a click opens a preview and the address stays the same
- **THEN** the next turn says both, and lists the preview's content first

#### Scenario: A look that failed

- **WHEN** no other item could be read
- **THEN** the next turn says whether the item did not open, a step on it failed or its field was too long

### Requirement: The AI can try without keeping

The AI MUST be able to mark an action as a try. A try MUST run like a step, MUST NOT be added to the workflow, and MUST be shown to the user as a try.

#### Scenario: Which tab holds the field

- **WHEN** the AI tries the tab "About the Job" to see what it shows
- **THEN** the tab opens, the outline is sent to the AI and no step is added

### Requirement: The AI tries another way before it asks

The first "stuck" or question after a failure MUST be sent back with the request to try another way, unless the answer needs something only the user knows. When the AI does ask, the panel MUST say what it tried.

#### Scenario: A click that changed nothing

- **WHEN** a click on a row changes nothing and the AI asks for help
- **THEN** it is first told to try another way, such as the link's address

#### Scenario: The user's own choice

- **WHEN** the AI asks which price limit means "cheap"
- **THEN** the question is shown at once

### Requirement: Reads inside a repeat belong to the current item

A step inside a repeat that acts on the list's page MUST act on the current item. A step that can only find the first item's element MUST be refused and the AI told why.

#### Scenario: Title read from the list

- **WHEN** a repeat is open and the AI reads the job title from the item's row
- **THEN** the finished workflow reads each item's own title

#### Scenario: Cannot be tied to the item

- **WHEN** no locator finds the element inside each row
- **THEN** no step is added

### Requirement: Looking at other items reaches them

Looking at other items MUST wait for each item to show, MUST repeat only the steps up to the read that is looked up, MUST tell items apart by the item and not by the page address, and MUST report long texts as whether each of the user's words occurs in them.

#### Scenario: A close button among the steps

- **WHEN** the repeat's steps open an item, read a field and close the item
- **THEN** looking reads the field before anything closes the item

#### Scenario: A long list of countries

- **WHEN** the field holds 2,800 characters and the job names "Worldwide" and "Europe"
- **THEN** the AI is told on how many items each word occurs, without the text

### Requirement: A filter can ask for any of several words

The AI MUST be able to keep only items whose value contains any of several words the user wrote, without looking at other items first. Each such word MUST come from the user's words. Two filters MUST both hold.

#### Scenario: Technologies and place

- **WHEN** the user wrote "TypeScript, React or Node" and "Europe, worldwide counts"
- **THEN** an item is kept only when its skills contain one of the first three and its region contains one of the second

### Requirement: A value may be missing

The AI MUST be able to mark a value as one that not every item has. An item without it MUST be kept, with that value empty.

#### Scenario: Salary if shown

- **WHEN** an item shows no salary
- **THEN** its row is saved with an empty salary

### Requirement: Items are opened by their own address when they have one

When an item of a list is a link with its own address, the AI's repeat MUST open that address in the run's tab, and a saved "page_url" MUST be that item's address.

#### Scenario: Preview on click

- **WHEN** clicking a row shows a preview but the row links to the item's page
- **THEN** the workflow opens each item's page and saves its address

#### Scenario: No address

- **WHEN** the item is not a link
- **THEN** it is clicked, and "page_url" is not used to tell rows apart while every item has the same address

### Requirement: Only new items are done when the job says so

When the user's sentence asks for items not seen before, the finished workflow MUST skip items that an earlier successful run did.

#### Scenario: Second run

- **WHEN** 318 items were done yesterday and 4 are new today
- **THEN** only the 4 new ones are opened

### Requirement: The AI stays on the sites the user allowed

The AI MUST NOT read or act on a page of a site the user did not allow for the workflow, also when a button, form or redirect moved the tab there.

#### Scenario: A button leads elsewhere

- **WHEN** a press moves the tab to another site
- **THEN** nothing there is read or pressed and the user is asked or told

### Requirement: Only what the user gave is typed

The AI MUST NOT type a value that was read off a page.

#### Scenario: A value from a page

- **WHEN** the AI answers with the placeholder of a value it saw on a page
- **THEN** nothing is typed

### Requirement: A payment is never repeated unknowingly

After a payment button was pressed, or may have been, the AI MUST NOT press it again by itself, a later question MUST say so, and a tab the payment opened MUST stay open. When the page did not answer, or the extension restarted during the press, the AI MUST wait for the user.

#### Scenario: Slow payment page

- **WHEN** the page does not answer after the press
- **THEN** the panel says it is not known whether the payment went through, and the AI waits

#### Scenario: The button reads otherwise

- **WHEN** the button's words change after the user's "Yes"
- **THEN** it is not pressed

### Requirement: An item counts as shown only on the loaded page

After the extension opens or reloads a page during a build, it MUST NOT act on the page that was there before. A page that does not finish loading MUST be taken as it is after a time limit. When a repeat's step fails on an item opened from its list, the item MUST be opened from the list once more before it counts as failed.

#### Scenario: Slow reload of the list

- **WHEN** the list is opened again and the old page still answers while the new one loads
- **THEN** the item is opened only on the new page

### Requirement: A few odd entries do not stop opening by address

A long list MUST still be opened by address when one entry in 20 leads to the list's own page, or one address in 10 is repeated. A list whose links do not tell its items apart MUST be clicked.

#### Scenario: "View all" in a list of jobs

- **WHEN** 317 jobs are followed by a "view all" entry
- **THEN** each job's own page is opened

### Requirement: The AI learns why an item could not be shown

When an item cannot be shown again, the AI MUST get one turn with the step that failed and why before the user is asked.

#### Scenario: A tab that is not there

- **WHEN** a step of the repeat finds nothing on a reopened item
- **THEN** the next turn names that step, and the AI can take it out

### Requirement: The AI names only elements it was sent

An element that is not in the latest outline sent to the AI MUST be refused, also when the page still knows it.

#### Scenario: A guessed id

- **WHEN** the AI names an id it was not sent
- **THEN** nothing is read or pressed and the AI is told to use an id from the outline

### Requirement: Not saving a value does not drop a rule

The AI MUST be told to keep reading a value that a rule of the job needs when the user only does not want it saved, and to say when a rule will not be checked.

#### Scenario: "I do not want to keep region"

- **WHEN** the job filters on region and the user does not want region saved
- **THEN** region is left out of the saved row and the AI is told not to drop its read

### Requirement: An advert is no item of a list

In a list of 20 or more, when at least 19 links in 20 lead into one folder of the site, the others MUST be left out of a list the AI names. A list the user points at MUST stay as found.

#### Scenario: An advert among jobs

- **WHEN** 317 entries link into the jobs folder and one links to an advert
- **THEN** the repeat runs over the 317 jobs

### Requirement: A rule about words reads the whole field

When the AI states a "contains" or "does not contain" rule on a section heading below the page title, the section MUST be read; on one link of a list of three or more, the list.

#### Scenario: A country among many

- **WHEN** the AI puts the rule "Estonia" on the Estonia link of a country list
- **THEN** every item's whole country list is read

### Requirement: The AI learns when the shown item fails its rule

When the AI's condition does not hold for the item shown, the AI MUST be told so in its next turn.

#### Scenario: Words the site does not use

- **WHEN** the rule asks for "Europe" and the page lists countries
- **THEN** the AI is told the item does not meet the rule it added

### Requirement: The sign of a loaded page is always there

The check that a clicked or opened page has loaded MUST NOT rest on a value that may be missing, nor on one a condition reads, when a later value can serve. A page opened by an item's address MUST NOT rest on such a value at all.

#### Scenario: A rule on a block some pages lack

- **WHEN** the first read on an item is that of a condition
- **THEN** the check names a later value, or only that the page is there

## MODIFIED Requirements

### Requirement: The AI judges whether a step moves money

Every click, download or opened link the AI chooses MUST say whether it could pay, order, transfer or subscribe, with a short reason. Opening a page about payments MUST NOT count. A step judged to move money MUST wait for the user's "Yes" on a question that names the button and says money may be spent. A step without this judgement MUST be refused. Such a step MUST NOT become part of the workflow.

#### Scenario: Money word in a job ad

- **WHEN** the AI opens the link "Payment specialist"
- **THEN** it runs without a question

#### Scenario: Payment in another language

- **WHEN** the button starts a transfer, its name is on no fixed list, and the AI judges that it moves money
- **THEN** nothing runs before the user's "Yes"

#### Scenario: Judgement missing

- **WHEN** the AI chooses a click without a judgement
- **THEN** nothing runs and the next turn asks for it

#### Scenario: Button that starts a download

- **WHEN** the AI judges the button "Get the file" harmless and chooses a download on it
- **THEN** it runs without a question

### Requirement: Clear payment buttons are blocked whatever the AI says

A click on a button whose own name is a clear payment phrase MUST wait for the user's "Yes", also when the AI judged it harmless. For a group, every name MUST be checked, and one question MUST NOT cover more than one payment. A saved workflow MUST NOT press such a button. The check MUST NOT apply to links that lead to a web address, to reading or waiting, or to text near the element.

#### Scenario: AI is wrong about a payment button

- **WHEN** the AI judges the button "Pay now" harmless
- **THEN** nothing is pressed before the user's "Yes" and the button is not kept as a step

#### Scenario: Payment button called a download

- **WHEN** the AI chooses a download on the button "Place order"
- **THEN** nothing is pressed before the user's "Yes"

#### Scenario: Harmless button with a money word

- **WHEN** the button is "Payment history" and the AI judges that it only shows a list
- **THEN** it runs without a question

#### Scenario: Payment text nearby

- **WHEN** the button is "Download PDF" and the text beside it is "Payment due"
- **THEN** the fixed check does not ask

#### Scenario: One payment button in a group

- **WHEN** the repeat would click 10 similar buttons and one of them is "Pay now"
- **THEN** that button is not clicked, the panel names it, and the repeat is not made with it

## REMOVED Requirements

### Requirement: Every step is one question

**Reason**: The AI acts by itself (owner's decision).
**Migration**: Replaced by "The AI carries out its steps by itself", "Stop halts the AI at once" and "The user can take a step back".

### Requirement: Steps that may send data run only after approval

**Reason**: The owner allows the AI to send forms during building. Payments keep a question.
**Migration**: The approval of the finished version stays and lists every step that sent data.

### Requirement: Repeating for every item is the user's choice

**Reason**: The AI decides; the user can take it back.
**Migration**: "Only this one" is offered on the line that reports the repeat.

### Requirement: An open repeat is shown and ended by the user

**Reason**: The AI ends the repeat by itself.
**Migration**: The panel still shows the open repeat, and the user can end it or take the end back.

### Requirement: The current step can be cancelled

**Reason**: A button that waits for the action to end cannot stop an AI that acts by itself.
**Migration**: Replaced by "Stop halts the AI at once".
