## ADDED Requirements

### Requirement: A guided session builds the workflow on the live page

The user MUST be able to start a guided session from the side panel on the page where the job begins, by describing the whole job in their own words. The session MUST build the workflow one confirmed step at a time and MUST end with a draft version, never with steps that were not run in the session.

#### Scenario: Session started on the start page

- **WHEN** the user opens the panel on a portal's home page and describes "download last month's invoice PDF"
- **THEN** a guided session starts with that page's URL as the start URL and the description as its goal

#### Scenario: Draft holds only confirmed steps

- **WHEN** a session ends after five proposals of which the user rejected one
- **THEN** the draft version contains the four confirmed steps and not the rejected one

### Requirement: The AI proposes one step at a time by outline id

Each model turn MUST contain exactly one of: one proposed step, at most three questions, or a done claim. A proposed step's target MUST be an id from the latest page outline and its type MUST be in the step vocabulary. Any other answer MUST be refused and sent back as the next turn.

#### Scenario: Unknown id

- **WHEN** the model proposes a click on "e999" and the latest outline has no such id
- **THEN** nothing runs and the next turn names the unknown id

#### Scenario: Selector instead of id

- **WHEN** the model answers with a CSS selector as the target
- **THEN** the answer is refused and the next turn says targets are outline ids

### Requirement: A proposed target is highlighted before anything runs

Before a proposed step runs or is shown for approval, its target MUST be highlighted on the page in the proposal state and scrolled into view. When the target matches more than one element, all matches MUST be shown numbered and the step MUST NOT run until one is chosen.

#### Scenario: Proposal highlighted

- **WHEN** the model proposes clicking "Reports"
- **THEN** the Reports link carries the proposal outline and the panel names the step before it runs

### Requirement: Steps that may send data run only after approval

A proposed step MUST run without asking only when it is a page load, a wait, an extract, a save, a download or a click on a navigation target. Every other step MUST run only after the user approves it in the panel. A step that sent data unexpectedly MUST hold the session for the effect question.

#### Scenario: Search button

- **WHEN** the model proposes clicking a "Search" button inside a form
- **THEN** the panel asks for approval and the click happens only after the user approves

#### Scenario: Link that posts data

- **WHEN** a click on a navigation link made the page send data
- **THEN** the session stops at that step and asks whether it changed anything on the site

### Requirement: The product checks each step before the user confirms

After a step runs, the extension MUST check, without a model call, that its expected result is met, that a locator matches only the acted-on element, and that no effect question is open. It MUST show the result in one line, and only then ask the user to confirm the step.

#### Scenario: Expected heading missing

- **WHEN** a click runs and the expected "Monthly reports" heading does not appear
- **THEN** the panel shows the failed check and no confirm button, and the failure goes to the model in the next turn

#### Scenario: Checks pass

- **WHEN** all three checks pass
- **THEN** the panel shows the one-line result and a confirm button for the user

### Requirement: The user can point at what they mean

At any proposal or question the user MUST be able to switch to pick mode, point at an element, and choose either to have the step done on it or to give it as context. A picked element MUST reach the model as its outline id.

#### Scenario: Wrong target corrected

- **WHEN** the user rejects a proposal, picks the correct button and chooses "Do this"
- **THEN** the next proposal targets the picked element's id

### Requirement: A session ends only when its goal checks pass

A done claim MUST be accepted only when the session's goal checks pass: a downloaded file of the expected type, or the expected values extracted. A refused claim MUST be sent back to the model naming the failed check.

#### Scenario: Premature done

- **WHEN** the model claims done but no file has been downloaded in a download job
- **THEN** the claim is refused and the next turn names the missing download

### Requirement: A cold replay closes the session

After the done claim is accepted and the standing questions are answered, the draft MUST be replayed from the start URL in a new tab through the readiness self-test, compared with the session's step log. Its failure report MUST return to the model within the existing attempt limits.

#### Scenario: Replay depends on session state

- **WHEN** the cold replay fails because a filter set during the session is not in the draft
- **THEN** the failure report names the step and check, and the model gets it as the next turn

### Requirement: Workflows are edited through the conversation

The user MUST be able to request a change to an approved workflow in their own words. The result MUST be stored as a draft version with a change note, replayed cold, and approved through the approval screen that leads with what changed.

#### Scenario: Change file type

- **WHEN** the user asks to download the PDF instead of the CSV
- **THEN** a new draft version exists with a change note, its cold replay result is shown, and approval shows the changed step first

### Requirement: Settings change without AI

The schedule, notifications, late-run window and workflow name MUST be changeable with direct controls that make no model call.

#### Scenario: New run time

- **WHEN** the user moves the schedule from 08:00 to 09:00
- **THEN** no AI request is sent and no new workflow version is drafted

### Requirement: Free accounts get one hosted workflow

Without the hosted-AI entitlement, a paired account with a verified email MUST get hosted builds until its first guided-session workflow is approved. Then the trial MUST be marked used, and further hosted builds and edits MUST be refused with the upgrade path and the own-key route.

#### Scenario: Abandoned attempt

- **WHEN** a free user abandons a hosted session before approval
- **THEN** the trial is still available, and the session's cost counts toward the trial cap

#### Scenario: Second workflow

- **WHEN** a free user whose trial workflow is approved starts a hosted session for a new workflow
- **THEN** no request is sent and the panel offers the upgrade path and the own-key route

### Requirement: Trial spending is capped per account and in total

The server MUST refuse a trial request once the account's trial cost has reached its cap, or once today's total trial cost across accounts has reached the global cap. The panel MUST say which cap was reached and offer the own-key route.

#### Scenario: Global cap reached

- **WHEN** today's total trial spend has reached the global cap
- **THEN** a new trial request is refused with the reset time and the panel offers the own-key route

### Requirement: Builder calls are measured per step

Every guided-session and edit call MUST record its purpose, the session and step index, input and output tokens, cost, and the outline's entry count and size, without any prompt or answer text. Own-key calls MUST record the same on the device.

#### Scenario: Own-key session

- **WHEN** a six-step session runs on the own-key route
- **THEN** the device's usage store holds one row per call with step index and tokens, and no row holds page text

### Requirement: Building runs on the own-key or hosted route

The user MUST be able to build a workflow with their own API key for a supported provider, without a paired account, or on the hosted route. Every route MUST produce a document that is validated and stored as an unapproved draft version.

#### Scenario: Own key on an unpaired device

- **WHEN** an unpaired user with an API key completes a guided session
- **THEN** a draft version exists and the approval screen is shown for it

#### Scenario: No copy-and-paste route

- **WHEN** the user opens the route picker
- **THEN** it offers the own-key and hosted routes only

## MODIFIED Requirements

### Requirement: Drafts come from the recording and the conversation

The agent MUST build each draft from the guided session's confirmed steps, the user's words and answers, or from a recording where the recorder is still offered, and MUST store it as a draft version of the workflow. Every value the user marked as changing MUST become a named typed input in the draft.

#### Scenario: Marked value becomes an input

- **WHEN** the user said the statement month changes each time during a session
- **THEN** the draft declares a month input and the steps reference it by placeholder

#### Scenario: Draft stored as a version

- **WHEN** drafting finishes
- **THEN** the result is stored as a draft version of the workflow, not as loose output

### Requirement: The product asks the standing questions

The two standing questions MUST be asked by the product before the cold replay, after the session's done claim is accepted, and stored in the workflow's standing answers. Questions from the model MUST be limited to three per turn.

#### Scenario: Model asks five questions

- **WHEN** a model answer contains five questions
- **THEN** the panel shows the first three, and the next turn tells the model that only three are allowed

### Requirement: Hosted drafting needs the hosted-AI entitlement

The hosted route MUST be offered to every user. It MUST send a request only for a paired account with the hosted-AI entitlement, an available trial, or a trial-workflow repair within its monthly count. Otherwise the panel MUST show the upgrade path and the own-key route.

#### Scenario: Free account picks hosted

- **WHEN** a paired free-plan user with a used trial chooses the hosted route for a new workflow
- **THEN** no request is sent and the panel links to the upgrade page and the own-key setup

#### Scenario: Solo account drafts

- **WHEN** a Solo user builds on the hosted route
- **THEN** each proposal is parsed and validated, and the result is stored as an unapproved draft version as on the own-key route

### Requirement: Hosted AI caps are enforced on the server

The server MUST refuse a hosted request that would exceed the account's monthly AI cost cap, the workflow's daily attempt cap or a trial cap, whatever the device reports. The panel MUST state which cap was reached and when it resets, and MUST offer the own-key route.

#### Scenario: Monthly cap reached

- **WHEN** an account's month-to-date hosted AI cost has reached its cap
- **THEN** the request is refused with the month scope and reset time, and the panel offers the own-key route

#### Scenario: Modified client floods one workflow

- **WHEN** a client sends an eleventh hosted request for one workflow within a rolling day
- **THEN** the server refuses it with the workflow scope

### Requirement: Hosted AI cost is attributed

Every hosted AI call MUST record the account, the workflow, the purpose (build-step, draft, edit or repair), whether it was a trial call, the model, the token counts and the cost, and MUST NOT record any prompt or answer text.

#### Scenario: Repair call recorded

- **WHEN** a hosted repair request completes
- **THEN** one usage row exists with purpose repair and the workflow's id, and no text column exists to hold content

#### Scenario: Trial step recorded

- **WHEN** a trial build step completes
- **THEN** its usage row has purpose build-step and is marked as a trial call

## REMOVED Requirements

### Requirement: Drafting runs through a route the user chooses

**Reason**: The copy-and-paste route cannot run the live step loop and is removed (decision-log 024).
**Migration**: Replaced by "Building runs on the own-key or hosted route" above.

### Requirement: A chat connector can draft from a shared recording

**Reason**: Drafting in a chat cannot run the live step loop and was judged unusable for creation (decision-log 024).
**Migration**: Users build with their own key or the hosted route. The connector's server and OAuth stay in place, switched off, for later read-only uses.

### Requirement: The connector returns validation errors to the chat

**Reason**: The connector no longer accepts drafts.
**Migration**: None; validation errors go to the model in the builder's next turn.

### Requirement: Connector tools declare whether they change anything

**Reason**: The connector has no tools after this change and is switched off.
**Migration**: A future change that adds connector tools must state this rule again for its tools.
