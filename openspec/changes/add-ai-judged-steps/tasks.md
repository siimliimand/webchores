# Tasks

## 1. Money check

- [x] 1.1 Record the decision in `docs/decision-log.md` (amends 037.6, 041.3, 043.3 and 043.4) and verify that it names what is removed and why
- [x] 1.2 `isClearPaymentName` in a module shared by recorder, builder and content scripts; verify with tests for every phrase, "Pay €49", "Payment history", "Payment specialist", "Pay slips" and the Estonian phrases
- [x] 1.3 `classifyEffect` uses it for steps that click something other than a web link, on the element's own name only; verify with tests for a read, a web link, a `#` link, a button, nearby text, and a download on a payment button
- [x] 1.4 Remove the money reason from `groupBlock`, the protocol and the panel; verify with a session test that 30 ads with "Payment specialist" can all be chosen
- [x] 1.5 The frame checks every group member that is not a web link and reports the payment buttons, and a step that clicks is refused for them; verify with tests that "Pay now" refuses the step by name and that taking it out allows it

## 2. The AI's judgement

- [x] 2.1 `money` in the answer contract, parser and prompt of `packages/drafting`; verify with parser tests for present, missing and malformed judgements, and a prompt test for the rule about pages that only show payments
- [x] 2.2 A step judged to move money ends the instruction with the reason; verify with session tests that nothing runs, and that the fixed list wins over a wrong "harmless"
- [x] 2.3 Show the reason in the panel; verify with a panel test

## 3. The AI does what the quick actions did

- [x] 3.1 `extract` with `"each": true` reads in every row when the group was chosen; verify with session tests for rows, a field outside the row, and "Only this one"
- [x] 3.2 `condition` with `"further": true` adds to the open condition; verify with session tests for success, no open condition, a step that follows, and ten comparisons
- [x] 3.3 Accept `nextPages` for a picked pager after an ended repeat; verify with session tests for a number, a next link, no ended repeat and a page that fails
- [x] 3.4 The instruction turn names what is possible now; verify with prompt tests for a group, an open condition and a pager, and that no other item's name is in the text
- [x] 3.5 Change a value's name on the confirm card; verify with session and panel tests for a new name, an invalid one and one in use

## 4. Remove the quick actions

- [x] 4.1 Rewrite the session tests that set up steps with `pickAction` so that they use a scripted AI answer; verify that they pass while `pickAction` still exists
- [x] 4.2 Remove `pickAction`, its message, API function and `pickActionsFor`; verify with typecheck, lint and tests
- [x] 4.3 Remove `PickedActions` and its styles, and make the description the card's main field; verify with panel tests that a picked link shows no quick action, and with a screenshot at 320 px

## 5. Cancel this step

- [x] 5.1 `requestId` for each send, stale answers dropped, and `drive` going on with a waiting turn; verify with session tests for a late answer, a late error, and a new description sent before the old answer is back
- [x] 5.2 `cancelStep` for every state in design decision 7; verify with one session test for each state that confirmed steps stay, nothing is added and no request is sent
- [x] 5.3 "Cancel this step" on every card of an open step, disabled while an action runs; remove "Point at something else"; verify with panel tests for each card and for no open step
- [x] 5.4 Verify with a session test that cancelling after a click that changed the page shows the moved-page notice

## 6. Change an earlier step

- [x] 6.1 Split the re-running of steps out of `rewindToFailure`; verify that its tests still pass and that a new test gets to a step inside a repeat without downloads or rows
- [x] 6.2 `changeStep` with `session.change`, the log cut before the changed step; verify with session tests for a replaced read, the kept name, a step in a path, a worker restart, and a page that cannot be reached
- [x] 6.3 Check the later steps after a change, with the choice to remove them or keep the old step; verify with session tests for all working, the fourth failing, the old step kept, and a repeat given up
- [x] 6.4 Cancelling a change restores every step and goes back to the end; verify with a session test before and after the new step ran
- [x] 6.5 `editStep` for a value's name, a comparison and a file name; verify with session tests that uses are renamed, a name in use is refused, and a tried repeat counts as not tried
- [x] 6.6 "Change" on each step that can be changed, the in-place fields, and the question about later steps; verify with panel tests, names for screen readers, and a screenshot at 320 px

## 7. Runs and recordings

- [x] 7.1 Check the name right before `el.click()`; verify with page tests for a payment button, a web link and a renamed button
- [x] 7.2 The new failure in the interpreter, neither repairable nor retried, with its text for the user; verify with interpreter tests for a single step and for the fourth item of a repeat
- [x] 7.3 The recorder locks only clear payment buttons, and other money words ask the effect question; verify with recorder, draft and replay tests, including an old recording with `moneyLocked`

## 8. Whole flow

- [x] 8.1 Update the builder end-to-end tests to describe every step against the scripted AI; verify with `pnpm e2e`
- [x] 8.2 New end-to-end test: choose all ads with "Payment specialist" among them, read in rows, cancel one step while the AI works, change an earlier step, then finish; verify that the draft holds only the confirmed steps
- [x] 8.3 Check privacy, help and store texts for "no AI request" and for what is blocked, and update them; verify with a search of `apps` and `docs`
- [x] 8.4 Review of the money check by a fresh reviewer; verify that findings are fixed or recorded
- [x] 8.5 Run typecheck, lint, all unit tests, the extension build and its manifest test; verify that all pass
- [ ] 8.6 Build one workflow on a real site with the owner's AI route and note the number of turns in `docs/soak-findings.md`; verify that it stays under the cap
