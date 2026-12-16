# Tasks

## 1. Repeats without dead ends (useful alone)

- [x] 1.1 Record the decision in `docs/decision-log.md` (amends 038 and 041) and verify that it names what is removed and why
- [x] 1.2 Pass the repeat to `goBack` and `tryItem`, and let `tryRepeat` take an ended repeat; verify with tests that an ended repeat is tried, its steps stay unchanged and the page from before is shown again
- [x] 1.3 Keep `triedRepeats` right when steps are removed and renumbered; verify with a test that removing an earlier step keeps a tried repeat tried
- [x] 1.4 One removal function with `reopenItem` for the step that ended a repeat; verify with tests for the same tab, a new tab, following result pages and an item that cannot be opened
- [x] 1.5 Refuse to end a repeat that only opens its items; verify with tests for this, for a read and for a download per row
- [x] 1.6 Rows take values from the open repeat only; verify with a test built on the two repeats of the 2026-12-16 session
- [x] 1.7 Buttons in the loose-ends notice that end or try the named repeat; verify with panel tests

## 2. Conditions that do not match

- [x] 2.1 Send the read text to the panel and never to a turn; verify with tests for both
- [x] 2.2 The warning card with "Point somewhere else" and "Keep it"; verify with panel tests for a match, no match and an empty value

## 3. The step list

- [x] 3.1 Pure function from log to `stepList`; verify with tests for no repeat, an open repeat, an ended one with pages, reads in rows, two repeats and long names
- [x] 3.2 `stepList` in the session status and protocol; verify with protocol tests
- [x] 3.3 The list component with blocks, icons, removal and the mark for the next step, on every card; verify with panel tests, including names for screen readers
- [x] 3.4 Styles for 320 px and wider, light and dark; verify with screenshots of the cvkeskus example
- [x] 3.5 Remove `steps`, `stepIds` and "Remove last step"; verify with typecheck and tests

## 4. Pointing first

- [x] 4.1 `isWaiting` and automatic arming after each confirmed step, after a page load and at the start, with pause and resume; verify with tests, including an arming that fails
- [x] 4.2 User controls work while pointing and arm again after a page change; verify with tests for finish, end, try, row and remove
- [x] 4.3 `start` without instruction and without a request; the start prompt and the first-request gate move to the first description; verify with tests that a session of actions only sends nothing and that the first request is shown before it is sent
- [x] 4.4 Start screen with name, optional goal and AI route; verify with panel tests
- [x] 4.5 One pointing card: group choice, actions, then the description; remove the free text box, "Let me show you" and "Let AI suggest"; verify with panel tests that no description field shows without an element
- [x] 4.6 "Repeat for all result pages" for a picked pager; verify with tests for numbers, a next link, no ended repeat and a page that fails

## 5. One step from the AI

- [x] 5.1 `instructionTarget` with the refusals in design decision 3, found again after an outline refresh; verify with a test for each row of the table and for a target that is gone
- [x] 5.2 Each confirmed step ends the instruction, and two refusals end it with a notice; verify with tests
- [x] 5.3 Prompt and answer rules in `packages/drafting` for one element and one step; verify with prompt tests that going back, rows, pages and suggestions are no longer described
- [x] 5.4 Remove the suggest path from session, protocol and prompt; verify with typecheck and tests

## 6. Edits, repairs and saved sessions

- [x] 6.1 An edit waits for pointing after the kept steps ran, and shows the change request; verify with session and panel tests
- [x] 6.2 "Show the failing step again" names the steps that go, rewinds and waits for pointing; verify with tests that no request is sent
- [x] 6.3 Load sessions of the previous version; verify with a test for each old state

## 7. Whole flow

- [x] 7.1 Rewrite the builder end-to-end tests that type instructions; verify with `pnpm e2e`
- [x] 7.2 End-to-end test on the fixture portal: start, open all items, read, condition, row, try, end, pages, finish, without an AI request; verify that the CSV holds the expected rows
- [x] 7.3 Update `README.md` and store texts that describe the old start screen; verify by search for the removed labels
- [x] 7.4 Run typecheck, lint, all unit tests, the extension build and the manifest test; verify that all pass
- [x] 7.6 Added while building: "Larger area" and "Smaller area" replace the mouse wheel; verify with frame, session and panel tests
- [x] 7.7 Added while building: the test run does not fail on result pages or on a condition no tested item meets; verify with self-test unit tests and the end-to-end test of 7.2
- [x] 7.8 Found in the owner's second session: the picked element is in every outline sent, and a value in a box of fields is found by its caption; verify with session, caption and end-to-end tests
- [ ] 7.5 The owner builds the cvkeskus.ee workflow again from the start; verify by its CSV and record the result in `docs/soak-findings.md`

## Workflow follow-up

- Archive only after `add-guided-builder`, `add-user-led-builder-steps`, `add-builder-conditions-and-paging` and `add-point-first-building`.
