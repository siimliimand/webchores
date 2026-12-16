# Spec Delta

## ADDED Requirements

### Requirement: The user chooses one element or the group while pointing

When a picked element has others like it, the panel MUST offer "Only this one" and all similar ones with their number before any step is proposed. "Only this one" MUST be preselected. The choice MUST apply to the step that follows. All similar ones MUST NOT be offered while a repeat is open, or for opening or downloading when one of them moves money.

#### Scenario: All ads chosen

- **WHEN** the user picks one of 30 ads, chooses all 30 and then "Open"
- **THEN** the proposed step opens this ad and starts a repeat over all 30

#### Scenario: Nothing chosen

- **WHEN** the user picks one of 30 ads and chooses "Open" without changing the preselection
- **THEN** the step opens only that ad and no repeat starts

#### Scenario: A payment button in the group

- **WHEN** one of the similar buttons is "Pay now"
- **THEN** opening or downloading is possible only for this one

### Requirement: Actions that fit the picked element are offered

For a picked element the panel MUST offer the actions that fit it: open for a link or button, download for a link or button, read for an element with a text, and a condition for an element with a text inside a repeat. A chosen action MUST become a proposed step without an AI request, and MUST pass the same approval, checks and confirmation as a step the AI proposes.

#### Scenario: Open a link

- **WHEN** the user picks the link "Billing" and chooses "Open"
- **THEN** the step runs under the usual rules, the panel asks the user to confirm it, and no AI request is sent

#### Scenario: A button that may send data

- **WHEN** the user picks the button "Submit report" and chooses "Open"
- **THEN** nothing runs before the user approves the step

#### Scenario: A form field

- **WHEN** the user picks a search box
- **THEN** no action is offered and the panel asks the user to describe what to do

### Requirement: A picked element can be described in words

The user MUST be able to add a description to a picked element or group instead of choosing an action. The AI MUST then get the description together with the picked element and whether the group was chosen, and MUST answer with a step or a question. It MUST NOT change the chosen group.

#### Scenario: Group with a description

- **WHEN** the user chooses all 30 ads and writes "open each and check Töö tüüp"
- **THEN** the AI's first proposal opens this ad for every item, without asking whether all are meant

#### Scenario: AI drops the group

- **WHEN** the AI answers a chosen group with a step for only one item
- **THEN** the proposal is refused and sent back as the next turn

### Requirement: Words and picked element are compared

When the user's words contain a caption that is on the page and the picked element belongs to another caption, the panel MUST ask which of the two is meant before a step is proposed, without an AI request. The value next to each caption MUST be shown.

#### Scenario: Wrong caption picked

- **WHEN** the user picks the value of "Töö aeg" and writes "only if Töö tüüp contains osaline"
- **THEN** the panel offers "Töö tüüp: täistööaeg" and "Töö aeg: Päevane vahetus", and the chosen one becomes the step's element

#### Scenario: Words without a caption

- **WHEN** the user picks a value and writes "keep only part-time jobs"
- **THEN** no such question is asked

### Requirement: Values are read from every row without opening it

When a group is chosen and the action is to read, the session MUST start a repeat over the rows that hold the elements and stay on the page. While that repeat is open, the user MUST be able to add more fields by picking them in the same row. The panel MUST show the number of rows and, for each field, the value in the picked row.

#### Scenario: Title and price

- **WHEN** the user reads the title of all 20 products and adds the price in the same row
- **THEN** the finished workflow saves one CSV with 20 rows and two columns

#### Scenario: Field outside the row

- **WHEN** the user adds a field and picks an element outside the picked row
- **THEN** nothing is added and the panel says that the field must be in the same row

#### Scenario: Row without the field

- **WHEN** 3 of 20 products show no price
- **THEN** those 3 rows are kept with an empty price, and every other price stands in its own product's row

### Requirement: The page suggests a name for a value that is read

When the user chooses to read an element, the panel MUST propose a name from its caption or column heading and let the user change it. It MUST ask for a name when the page gives none, and MUST refuse a name that is already used in the session.

#### Scenario: Name from the caption

- **WHEN** the user reads the value next to "Palk"
- **THEN** "Palk" is filled in as the column's name

### Requirement: The steps for an item can be tried on others

Before a repeat is ended, the user MUST be able to try its steps on other items. The extension MUST try up to 3 items, and up to 10 when the repeat has a condition whose both results have not been seen. The panel MUST show for each item its name, the values read, whether it matches, and any step that failed. Trying MUST NOT download, save rows or add a step, and MUST NOT send an AI request.

#### Scenario: A matching item is found

- **WHEN** the shown ad does not contain "osaline" and the sixth tried ad does
- **THEN** trying ends there and the panel shows five items that do not match and one that does

#### Scenario: A step fails on another item

- **WHEN** the field is missing on the second item tried
- **THEN** the panel names that item and the step, and the repeat stays open

#### Scenario: No match at all

- **WHEN** none of 10 tried items meets the condition
- **THEN** the panel says so and shows the values that were read

### Requirement: Any confirmed step can be removed

While the session waits, the user MUST be able to remove any confirmed step. Removing a step that opens a page or starts a repeat MUST also remove the steps after it, and the panel MUST name them and ask first. A step whose value a later step uses MUST NOT be removed alone; the panel MUST name the later step.

#### Scenario: Stray reading step

- **WHEN** the user removes the third of five steps, which only reads a value that nothing uses
- **THEN** the other four steps stay in their order

#### Scenario: Step that opened a page

- **WHEN** the user removes the second of five steps, which opened page 2
- **THEN** the panel names the three later steps, and removes all four after the user agrees

#### Scenario: Value in use

- **WHEN** the user removes the reading of "Palk" and a later step saves it in a row
- **THEN** nothing is removed and the panel names the step that saves the row

### Requirement: Loose ends are named before the session ends

When the user ends the building part, the panel MUST name every value that is read but neither saved nor used, every repeat that was not ended, and every repeat not tried on another item. The user MUST be able to go back or to continue anyway, and no AI request MUST be sent.

#### Scenario: Read but not saved

- **WHEN** a step reads "Töö aeg" and no condition or row uses it
- **THEN** the panel names "Töö aeg" and offers to go back or continue

#### Scenario: Nothing loose

- **WHEN** every value is used and the repeat was ended and tried
- **THEN** the session goes on without this question

## MODIFIED Requirements

### Requirement: Repeating for every item is the user's choice

When a click or download that ran is one of several similar items, the panel MUST let the user keep it for only that item or for every item, naming the number of items. It MUST preselect only that item unless the AI understood the instruction as every item. Every item MUST NOT be offered when one of the items moves money or a repeat is already open. When the user already chose while pointing, the panel MUST show that choice and MUST NOT ask again.

#### Scenario: Plain instruction on a list

- **WHEN** "open the first invoice" ran on a list of 12 invoices
- **THEN** the panel offers "Only this one" (preselected) and "All 12 items"

#### Scenario: Instruction names every item

- **WHEN** the user writes "download the PDF of every invoice"
- **THEN** every item is preselected and the user can still choose only this one

#### Scenario: A list with a payment button

- **WHEN** one of the similar items is a "Pay now" button
- **THEN** only this one is possible

#### Scenario: Chosen while pointing

- **WHEN** the user chose all 12 invoices while pointing and the step ran
- **THEN** the card says that it repeats for 12 items and offers no second choice
