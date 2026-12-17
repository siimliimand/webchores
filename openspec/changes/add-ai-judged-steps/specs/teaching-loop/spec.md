# Spec Delta

## ADDED Requirements

### Requirement: The AI judges whether a step moves money

Every click or download the AI proposes MUST say whether it could pay, order, transfer or subscribe, with a short reason. Opening a page that is about payments MUST NOT count. A step judged to move money MUST NOT run, and the panel MUST show the reason. A proposal without this judgement MUST be refused and sent back as the next turn. A step that presses a button, or a link that leads to no web address, MUST wait for the user's approval, also when it is a download.

#### Scenario: Money word in a job ad

- **WHEN** the user picks the link "Payment specialist" and asks to open it
- **THEN** the step is proposed and no money notice is shown

#### Scenario: Payment in another language

- **WHEN** the picked button starts a transfer, its name is on no fixed list, and the AI judges that it moves money
- **THEN** nothing runs, the panel shows the AI's reason, and the session waits for the next element

#### Scenario: Judgement missing

- **WHEN** the AI proposes a click without a judgement
- **THEN** nothing runs and the next turn asks for it

#### Scenario: Button that starts a download

- **WHEN** the AI judges the button "Get the file" harmless and proposes a download on it
- **THEN** the step waits for the user's approval before the button is pressed

### Requirement: Clear payment buttons are blocked whatever the AI says

A step that would click a button whose own name is a clear payment phrase MUST be refused, also when the AI judged it harmless. For a group, every name MUST be checked on the device. The check MUST NOT apply to links that lead to a web address, to reading or waiting, or to text near the element.

#### Scenario: AI is wrong about a payment button

- **WHEN** the AI judges the button "Pay now" harmless
- **THEN** nothing runs and the panel says that WebChores does not press payment buttons

#### Scenario: Payment button called a download

- **WHEN** the AI proposes a download on the button "Place order"
- **THEN** nothing runs

#### Scenario: Harmless button with a money word

- **WHEN** the picked button is "Payment history" and the AI judges that it only shows a list
- **THEN** the step is offered for approval like any other button

#### Scenario: Payment text nearby

- **WHEN** the picked button is "Download PDF" and the text beside it is "Payment due"
- **THEN** the fixed check does not refuse the step

#### Scenario: One payment button in a group

- **WHEN** the user chose all 10 similar buttons, one of them is "Pay now", and the step clicks them
- **THEN** the step is refused, and the panel names that button and offers to take it out of the group

### Requirement: The current step can be cancelled

While a step is open, every card MUST offer "Cancel this step", also while the AI is working. Cancelling MUST keep all confirmed steps, add nothing, and return to pointing without an AI request. An answer that arrives later MUST be ignored. While an action is being carried out on the page, the button MUST wait until it has ended.

#### Scenario: Cancelled before describing

- **WHEN** the user picked an element and cancels
- **THEN** the element is no longer picked and the next click picks a new one

#### Scenario: Cancelled while the AI works

- **WHEN** the user cancels while a request is being answered and then describes another element
- **THEN** the late answer changes nothing, and the new description is answered

#### Scenario: Cancelled after the step ran

- **WHEN** a click opened another page and the user cancels on the confirm card
- **THEN** the step is not added, and the panel says that the page has changed and offers to go back

#### Scenario: Cancelled at the effect question

- **WHEN** the panel asks whether the step changed something and the user cancels
- **THEN** the step is not added and the session waits for the next element

### Requirement: The AI can read in every row

When the user chose all similar elements and asks to read them, the AI MUST be able to propose reading the value in every row, without leaving the page. The extension MUST find the rows and refuse a field outside them.

#### Scenario: Prices of all products

- **WHEN** the user picks a price, chooses all 20 similar and writes "read the price"
- **THEN** the proposed step reads the price in each of the 20 rows

#### Scenario: Only this one

- **WHEN** the user keeps "Only this one" and writes "read the price"
- **THEN** one value is read and no repeat starts

### Requirement: A value's name can be changed before it is kept

When a step reads a value, the card MUST show the name the AI gave it and let the user change it. A name already used in the session MUST be refused.

#### Scenario: Better name

- **WHEN** the AI names the value "text" and the user changes it to "price" and confirms
- **THEN** the workflow stores the value as "price"

#### Scenario: Name in use

- **WHEN** the user changes the name to one that an earlier step uses
- **THEN** the step is not confirmed and the card says that the name is taken

### Requirement: A confirmed step can be shown again

While the session waits, the user MUST be able to change a confirmed step that acts on or reads an element. The session MUST go to the page where the step was made, mark its old element and wait for pointing. The new step MUST take the old one's place only when it is confirmed. Until then the old step MUST stay in the workflow. Getting there MUST NOT download, save rows or send an AI request.

#### Scenario: Wrong field read

- **WHEN** the user changes the third of six steps, points at "Töö tüüp" instead of "Töö aeg", and confirms
- **THEN** the third step reads "Töö tüüp" and the other five steps are unchanged

#### Scenario: Change cancelled

- **WHEN** the user starts changing a step and chooses "Cancel this step"
- **THEN** all steps are as they were, and the session goes back to where the next step is made

#### Scenario: Page cannot be reached

- **WHEN** one of the steps before it does not work when it is run again
- **THEN** the panel names that step, and no step is changed

#### Scenario: Step without an element

- **WHEN** the list shows a way back to the list, a tab step or the result pages
- **THEN** that step can be removed but has no "Change" button

### Requirement: Later steps are kept when they still work

After a changed step is confirmed, the extension MUST check the later steps in order. When all work, they MUST be kept. Otherwise the panel MUST name the first one that does not work and all after it, and the user MUST choose between removing those and keeping the old step. The check MUST NOT download, save rows or send an AI request.

#### Scenario: Another link to the same kind of page

- **WHEN** the user changes the step that opened "Billing" to open "Invoices", and the two later steps work there
- **THEN** both later steps are kept

#### Scenario: Later steps no longer fit

- **WHEN** the fourth of six steps is not possible after the second was changed
- **THEN** the panel names steps four to six and removes them only after the user agrees

#### Scenario: Old step kept

- **WHEN** later steps no longer work and the user chooses to keep the old step
- **THEN** all six steps are as they were before the change

#### Scenario: Repeat given up

- **WHEN** the user changes the step that opens every ad into one that opens only this ad
- **THEN** the panel names the later steps of that repeat as steps that go

### Requirement: Names and comparisons are changed in place

The user MUST be able to change the name of a value, the comparison and value of a condition, and the file name of a saved row, without showing the step again and without an AI request. A new name MUST also be used by every step that uses the value. A changed condition MUST make its repeat count as not tried.

#### Scenario: Value renamed

- **WHEN** the user renames "text" to "price" and a later step saves it in a row
- **THEN** the row's column holds the value "price"

#### Scenario: Other limit

- **WHEN** the user changes "less than 1500" to "less than 1200" in a repeat that was tried
- **THEN** the condition uses 1200 and the panel offers to try the repeat again

#### Scenario: Value in use

- **WHEN** a read step whose value is saved in a row is changed into a click
- **THEN** the change is refused and the panel names the step that saves the row

## MODIFIED Requirements

### Requirement: The user chooses one element or the group while pointing

When a picked element has others like it, the panel MUST offer "Only this one" and all similar ones with their number before any step is proposed. "Only this one" MUST be preselected. The choice MUST apply to the step that follows. All similar ones MUST NOT be offered while a repeat is open. Words in the names of the elements MUST NOT limit the choice.

#### Scenario: All ads chosen

- **WHEN** the user picks one of 30 ads, chooses all 30 and writes "open it"
- **THEN** the proposed step opens this ad and starts a repeat over all 30

#### Scenario: Nothing chosen

- **WHEN** the user picks one of 30 ads and writes "open it" without changing the preselection
- **THEN** the step opens only that ad and no repeat starts

#### Scenario: Money word in one of the names

- **WHEN** one of the 30 ads is "Payment specialist"
- **THEN** all 30 can be chosen

### Requirement: A picked element can be described in words

The user MUST describe what should happen with the picked element or group. The AI MUST get the description together with the picked element and whether the group was chosen, and MUST answer with a step or a question. It MUST NOT change the chosen group. The panel MUST NOT offer ready-made actions that make a step without the AI.

#### Scenario: Group with a description

- **WHEN** the user chooses all 30 ads and writes "open each and check Töö tüüp"
- **THEN** the AI's first proposal opens this ad for every item, without asking whether all are meant

#### Scenario: AI drops the group

- **WHEN** the AI answers a chosen group with a step for only one item
- **THEN** the proposal is refused and sent back as the next turn

#### Scenario: Link picked

- **WHEN** the user picks the link "Billing"
- **THEN** the panel shows the description field and no "Open", "Download" or "Read the value" button

### Requirement: The AI does not steer the session

The AI MUST NOT go back, start or end a repeat the user did not choose, or save rows. It MUST be able to add result pages only when the user described a picked pager right after a repeat was ended. An answer that tries anything else MUST be refused without changing the page or the steps.

#### Scenario: Going back too early

- **WHEN** an ad was opened for every item and the AI answers with going back to the list
- **THEN** the ad stays open, the repeat stays open and no step is added

#### Scenario: Result pages asked for

- **WHEN** the user ended a repeat, picks "2" in the pager and writes "do this for all pages"
- **THEN** the panel shows the number of items found on the next page and asks the user to confirm

#### Scenario: Result pages without an ended repeat

- **WHEN** the AI proposes result pages while no repeat was just ended
- **THEN** the proposal is refused and no page is opened

### Requirement: The AI can propose a comparison but not the paths

For a described element the AI MUST be able to propose one comparison, with a value that occurs in the user's words. While a condition is open and no step follows it, the AI MUST be able to add the comparison to that condition when the user asks for it. It MUST NOT start or end a path, open or change a tab, or choose a destination. An answer that tries MUST be refused without changing the steps.

#### Scenario: Invented limit

- **WHEN** the user writes "only cheap ones" and the AI proposes "less than 1000"
- **THEN** the proposal is refused and the AI may ask the user for the limit

#### Scenario: Second comparison

- **WHEN** a condition on the price is open, and the user picks the town and writes "and only if it is Tartu"
- **THEN** the proposed comparison is added to the same condition

#### Scenario: Nothing to add to

- **WHEN** the AI proposes a further comparison and a step already follows the condition
- **THEN** the proposal is refused and sent back as the next turn

### Requirement: Values are read from every row without opening it

When a group is chosen and the confirmed step reads, the session MUST start a repeat over the rows that hold the elements and stay on the page. While that repeat is open, the user MUST be able to add more fields by picking and describing them in the same row. The panel MUST show the number of rows and, for each field, the value in the picked row.

#### Scenario: Title and price

- **WHEN** the user has the title of all 20 products read and adds the price in the same row
- **THEN** the finished workflow saves one CSV with 20 rows and two columns

#### Scenario: Field outside the row

- **WHEN** the user adds a field and picks an element outside the picked row
- **THEN** nothing is added and the panel says that the field must be in the same row

#### Scenario: Row without the field

- **WHEN** 3 of 20 products show no price
- **THEN** those 3 rows are kept with an empty price, and every other price stands in its own product's row

## REMOVED Requirements

### Requirement: Actions that fit the picked element are offered

**Reason**: Every step on the page goes through the AI, so that the AI can judge it. Two ways to make the same step also made the card harder to read.
**Migration**: The user describes the step. Reading in rows, further comparisons and result pages can be asked for in words.

### Requirement: The page suggests a name for a value that is read

**Reason**: The name field belonged to the removed "Read the value" button.
**Migration**: The AI names the value. Replaced by "A value's name can be changed before it is kept".

### Requirement: The user can drop an instruction

**Reason**: It did not cover a picked element or a working AI.
**Migration**: Replaced by "The current step can be cancelled".
