# Spec Delta

## ADDED Requirements

### Requirement: Steps can depend on a text on the page

While a repeat is open, an instruction MUST be able to make the remaining steps for an item depend on whether a value on the page contains, or does not contain, a text. The extension MUST evaluate the condition. The panel MUST show the value it read, the text and the result before the user confirms, and the user MUST be able to correct the text.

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

- **WHEN** the user asks for a condition while no repeat is open
- **THEN** the panel says that conditions work only inside a repeat, and no step is added

### Requirement: A row can be saved from the session

An instruction to save values MUST become a step that adds one row to a CSV file. Its columns MUST come only from values read in confirmed steps and the address of the open page. The confirm card MUST show the columns with the values of the shown item. Nothing MUST be written to the file during the session.

#### Scenario: Address of the ad

- **WHEN** the user writes "add the URL of this ad to cvkeskus.csv"
- **THEN** the card shows one column with the open ad's address and the file it goes to

#### Scenario: Value that was never read

- **WHEN** the AI proposes a column from a value that no confirmed step reads
- **THEN** the proposal is refused and the next turn names the missing value

### Requirement: The user chooses the file for rows

Before a step that saves rows can be confirmed, the panel MUST ask for its file with three choices: create a new file, choose an existing file, or keep it in Downloads. The first two MUST open the browser's file dialog, with the name from the instruction already filled in for a new file. The choice MUST be changeable later on the workflow's page.

#### Scenario: New file

- **WHEN** the user creates `cvkeskus.csv` in Documents
- **THEN** the card names that file and the step can be confirmed

#### Scenario: Dialog closed

- **WHEN** the user closes the file dialog without choosing
- **THEN** the panel still asks for the file and nothing is added to the workflow

#### Scenario: Existing file does not fit

- **WHEN** the chosen file has the columns "Name" and "Price" and the step saves "URL"
- **THEN** the panel names the columns that do not match, leaves the file unchanged and asks again

### Requirement: A repeat can continue on the next result pages

After the steps for one item are shown, the user MUST be able to repeat them on every further result page. The session MUST open the next page once and find the list there before the user confirms. The card MUST show the number of items found there and the most pages a run opens.

#### Scenario: Pager with numbers only

- **WHEN** the user writes "do the same on the next pages until there are none" on a list whose pager shows 1, 2, 3 … 41
- **THEN** page 2 opens, its items are counted, and the user confirms one choice instead of showing the steps again

#### Scenario: List not found on the next page

- **WHEN** the next page opens but the list is not recognised there
- **THEN** result pages cannot be confirmed, the panel says why, and the repeat for the first page is kept

#### Scenario: Address does not change

- **WHEN** going to the next page leaves the address as it was
- **THEN** the panel says that this kind of list is not supported and the repeat for the first page is kept

### Requirement: Questions with known answers are shown as a list

When a question from the AI has two to six possible answers, yes or no included, the panel MUST show a select with those answers in the question's language, with nothing preselected, plus a choice to write another answer. Every other question MUST keep its text box.

#### Scenario: Yes or no

- **WHEN** the AI asks "Kas sul on nimekirja vahekaart avatud?" with the answers "Jah" and "Ei"
- **THEN** the panel shows a select with "Jah", "Ei" and the choice to write another answer

#### Scenario: Answer not chosen

- **WHEN** the user has not chosen an answer in any list
- **THEN** the answers cannot be sent

#### Scenario: Options inside the text

- **WHEN** the AI offers two ways forward as the answers of one question
- **THEN** the select shows both ways in full and the user's choice is sent as written there

### Requirement: A download step needs a real download

A download step MUST be offered for confirmation only when the browser started a file download or a file was captured after the step ran. Otherwise it MUST count as a failed step, and the panel and the next AI turn MUST say that no file was downloaded.

#### Scenario: Click on plain text

- **WHEN** the AI proposes a download on a job description and no download starts
- **THEN** there is no confirm button, the panel says that no file was downloaded, and the step is not in the workflow

### Requirement: The panel says when an instruction added nothing

When the AI states that an instruction is finished and no step was confirmed for it, the panel MUST say next to the AI's words that nothing was added to the workflow.

#### Scenario: Claimed condition

- **WHEN** the AI answers that the ad contains "osaline" and that the instruction is done, without a confirmed step
- **THEN** the panel says that no step was added for this instruction

### Requirement: The last step can be removed

While the session waits for an instruction, the user MUST be able to remove the last confirmed step, again and again. Removing MUST NOT send an AI request or undo anything on the site. The AI MUST learn about it with the next instruction.

#### Scenario: Doubled step

- **WHEN** the same click on page "2" was confirmed twice and the user removes the last step
- **THEN** one of the two clicks remains and the moved-page notice applies to the address where the removed step began

#### Scenario: Step that opened a repeat

- **WHEN** the removed step is the one that opened an item for every item
- **THEN** no repeat is open any more

### Requirement: Every value that is read has a name

A step that reads a value MUST carry a name that is unique in the session. A proposal without a name, or with one already used, MUST be refused and sent back as the next turn.

#### Scenario: Read without a name

- **WHEN** the AI proposes to read an element and gives no name
- **THEN** nothing runs and the next turn asks for a name

### Requirement: The AI is not offered what it cannot receive

As long as pictures are not sent to the AI, a session MUST NOT offer the AI a screenshot request, and the user MUST NOT be asked to allow one.

#### Scenario: AI asks anyway

- **WHEN** the AI asks for a screenshot
- **THEN** the user sees no question, and the next turn tells the AI to ask the user to point at the element

## MODIFIED Requirements

### Requirement: A session ends only when its goal checks pass

Only the user MUST be able to end the building part of a session. The session MUST accept this only when its goal checks pass: a downloaded file of the expected type, a row saved to a file, or the expected values extracted. A refusal MUST tell the user in plain words what is missing, keep the session waiting, and send no AI request.

#### Scenario: Ended too early

- **WHEN** the user chooses "That's everything" but no confirmed step downloads a file, saves a row or reads a value
- **THEN** the panel says that the workflow does not save or read anything yet and asks "What next?"

#### Scenario: AI says it is finished

- **WHEN** the model states that the instruction is finished
- **THEN** the session waits for the user and neither the standing questions nor the test run start

#### Scenario: Rows are the result

- **WHEN** the workflow's only result is a row with the ad's address for each matching ad
- **THEN** "That's everything" is accepted
