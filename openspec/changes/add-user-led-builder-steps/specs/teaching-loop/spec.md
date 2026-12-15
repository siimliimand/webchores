# Spec Delta

## ADDED Requirements

### Requirement: The user leads the session one instruction at a time

After an instruction is finished, a guided session MUST wait and ask the user what to do next. While it waits, it MUST NOT send any AI request or run any step. The next instruction MUST be answered with the page as it is when the user sends it.

#### Scenario: Waiting after a finished instruction

- **WHEN** the user's instruction "open Billing" is finished and its step confirmed
- **THEN** the panel asks "What next?" and no AI request is sent until the user answers

#### Scenario: Page changed while waiting

- **WHEN** the list on the page finished loading after the last step and the user then sends an instruction
- **THEN** the request carries an outline that includes the loaded list

### Requirement: One instruction may take several confirmed steps

When an instruction needs several steps, the session MUST run and confirm them one by one under the same approval and check rules, and MUST ask for the next instruction only when the instruction is finished. When the AI marks a step as the instruction's last, confirming it MUST NOT send an AI request.

#### Scenario: Two actions in one instruction

- **WHEN** the user writes "open Billing and download the latest invoice"
- **THEN** two steps are proposed and confirmed separately, and "What next?" appears only after the second

#### Scenario: Last step confirmed

- **WHEN** the user confirms a step the AI marked as the instruction's last
- **THEN** the panel asks "What next?" at once and no AI request is sent

#### Scenario: Last step rejected

- **WHEN** the user rejects a step the AI marked as the instruction's last
- **THEN** the instruction stays open and the AI proposes another way

### Requirement: The AI suggests a step only when asked

While waiting, the user MUST be able to ask the AI for the next step towards the overall goal. The session MUST return to waiting after one confirmed step. When the session has no overall goal, the panel MUST ask for it first.

#### Scenario: One suggestion

- **WHEN** the user asks for a suggestion and confirms the suggested step
- **THEN** the session waits again and does not continue to a second step

#### Scenario: Nothing left to suggest

- **WHEN** the user asks for a suggestion and the AI answers that the goal is reached
- **THEN** the panel shows that answer and waits, and the session does not end by itself

#### Scenario: No goal yet

- **WHEN** the user asks for a suggestion in a session started without an overall goal
- **THEN** the panel asks what the finished workflow should do, and no AI request is sent before the answer

### Requirement: The user can drop an instruction

While an instruction is open and no step is running, the user MUST be able to drop it. The session MUST return to waiting, MUST keep every confirmed step, and MUST NOT keep an unconfirmed one.

#### Scenario: Dropped after one of two steps

- **WHEN** the user confirmed the first step of an instruction and drops it at the second proposal
- **THEN** the first step stays in the workflow, the second does not, and the panel asks "What next?"

### Requirement: Repeating for every item is the user's choice

When a click or download that ran is one of several similar items, the panel MUST let the user keep it for only that item or for every item, naming the number of items. It MUST preselect only that item unless the AI understood the instruction as every item. Every item MUST NOT be offered when one of the items moves money or a repeat is already open.

#### Scenario: Plain instruction on a list

- **WHEN** "open the first invoice" ran on a list of 12 invoices
- **THEN** the panel offers "Only this one" (preselected) and "All 12 items"

#### Scenario: Instruction names every item

- **WHEN** the user writes "download the PDF of every invoice"
- **THEN** every item is preselected and the user can still choose only this one

#### Scenario: A list with a payment button

- **WHEN** one of the similar items is a "Pay now" button
- **THEN** only this one is possible

### Requirement: An open repeat is shown and ended by the user

While steps are being repeated for every item of a list, the waiting panel MUST say so with the number of items and MUST offer to end the part that repeats. Ending it MUST return to the list without an AI request.

#### Scenario: Done with the item

- **WHEN** the user opened one of 12 items for every item, downloaded its file and chooses "Done with this item"
- **THEN** the session is back on the list, later steps are done once, and no AI request was sent

#### Scenario: The list is gone

- **WHEN** the list is not on its page when its address is opened again
- **THEN** the repeat stays open and the panel says the list could not be found again

### Requirement: Moves made by hand are pointed out

When the session's page has another address than where the last confirmed step ended, the panel MUST say before the next instruction is sent that the workflow will not repeat that move. It MUST offer to go back to that address or to continue anyway.

#### Scenario: User clicked a link while waiting

- **WHEN** the session waits on the invoices page, the user opens Settings by hand and sends an instruction
- **THEN** no AI request is sent until the user chooses to go back or to continue

#### Scenario: Going back

- **WHEN** the user chooses to go back
- **THEN** the session's tab shows the earlier address and the instruction is carried out there

## MODIFIED Requirements

### Requirement: A guided session builds the workflow on the live page

The user MUST be able to start a guided session from the side panel on the page where the job begins, by describing the first step, the overall goal, or both, in their own words. The session MUST build the workflow one confirmed step at a time and MUST end with a draft version, never with steps that were not run in the session.

#### Scenario: Session started on the start page

- **WHEN** the user opens the panel on a portal's home page and writes "open Billing" as the first step
- **THEN** a guided session starts with that page's URL as the start URL and that text as its first instruction

#### Scenario: Started with only a goal

- **WHEN** the user leaves the first step empty and gives the goal "download last month's invoice PDF"
- **THEN** the session starts by having the AI suggest the first step

#### Scenario: Draft holds only confirmed steps

- **WHEN** a session ends after five proposals of which the user rejected one
- **THEN** the draft version contains the four confirmed steps and not the rejected one

### Requirement: The AI proposes one step at a time by outline id

Each model turn MUST contain exactly one of: one proposed step, at most three questions, a request to go back or to see more of the page, or the statement that the instruction is finished. A proposed step's target MUST be an id from the latest page outline and its type MUST be in the step vocabulary. Any other answer MUST be refused and sent back as the next turn.

#### Scenario: Unknown id

- **WHEN** the model proposes a click on "e999" and the latest outline has no such id
- **THEN** nothing runs and the next turn names the unknown id

#### Scenario: Selector instead of id

- **WHEN** the model answers with a CSS selector as the target
- **THEN** the answer is refused and the next turn says targets are outline ids

### Requirement: A session ends only when its goal checks pass

Only the user MUST be able to end the building part of a session. The session MUST accept this only when its goal checks pass: a downloaded file of the expected type, or the expected values extracted. A refusal MUST tell the user in plain words what is missing, keep the session waiting, and send no AI request.

#### Scenario: Ended too early

- **WHEN** the user chooses "That's everything" but no confirmed step downloads a file or reads a value
- **THEN** the panel says that the workflow does not save or read anything yet and asks "What next?"

#### Scenario: AI says it is finished

- **WHEN** the model states that the instruction is finished
- **THEN** the session waits for the user and neither the standing questions nor the test run start

### Requirement: A cold replay closes the session

After the user ended the building part and the standing questions are answered, the draft MUST be replayed from the start URL in a new tab through the readiness self-test, compared with the session's step log. When the user lets the AI fix a failure, its report MUST go to the model within the existing attempt limits, and the session MUST wait for the user again once the fix is finished.

#### Scenario: Replay depends on session state

- **WHEN** the cold replay fails because a filter set during the session is not in the draft and the user chooses to let the AI fix it
- **THEN** the failure report names the step and check, and the model gets it as the next turn

#### Scenario: Fix finished

- **WHEN** the AI redid the failing step and the user confirmed it
- **THEN** the panel asks "What next?" and the next test run starts only after "That's everything"

### Requirement: The product asks the standing questions

The two standing questions MUST be asked by the product once, after the user ended the building part and before the cold replay, and stored in the workflow's standing answers. A new workflow's answers MUST NOT be preselected. Questions from the model MUST be limited to three per turn.

#### Scenario: Start screen

- **WHEN** the user starts a new guided session
- **THEN** neither standing question is asked before the first step

#### Scenario: Model asks five questions

- **WHEN** a model answer contains five questions
- **THEN** no question from that answer is shown, and the next turn tells the model that only three are allowed
