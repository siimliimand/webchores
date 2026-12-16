# Tasks

Phase 3 "AI teaching". Groups 1 to 3 are the first part and can be released alone. Start when groups 1 to 6 of `add-builder-conditions-and-paging` are committed.

## 1. Decision

- [x] 1.1 Add the decision-log entry amending 037 (who finds and corrects the group) and 038 (the repeat is chosen while pointing; steps without AI), and the pointer in Final Plan 2.10; verify both name this change

## 2. Finding and showing a group

- [x] 2.1 Turn `findSimilarItems` into `findGroup` with included and excluded elements as in design decision 2, and move `findListAgain` onto it; verify with fixtures for an added item in a second section, a banner told apart by class, a generated class, no fitting rule, and unchanged answers for one element, and record the time on a page with 2,000 rows in design.md
- [x] 2.2 Verify that a group's rule holds after a reload with new ids and other items, on two loads of a list fixture
- [x] 2.3 Add the group state to the overlay (solid for the picked element, dashed for the others, number), redrawn on scroll and limited to what is visible; verify with overlay tests including an unchanged page layout
- [x] 2.4 Keep pick mode on after a click and report added and removed elements; verify with tests that no event reaches the page in either choice and that Esc and "Stop pointing" end it at once

## 3. Choosing while pointing

- [x] 3.1 Keep the group in the session with the pick, through a service worker restart too; verify with session tests for choose, correct, undo of a click that fits no rule, and "Point again"
- [x] 3.2 Use the chosen group for the next step and state it on the confirm card without asking again; verify with tests for open and download, an open repeat, and a "Pay now" in the group
- [x] 3.3 Tell the AI the group's size and choice, and refuse a proposal that drops it; verify with prompt snapshots, and a privacy test that no name outside the outline is sent
- [x] 3.4 Build the panel part: "Only this one", "All N similar", "Select more like this", the number and the "cannot be told apart" message; verify with component tests for keyboard use and labels
- [x] 3.5 Add an end-to-end test that picks one of 30 ads, adds one, removes a banner, opens every item and runs the workflow; verify the run opens exactly the chosen ads

## 4. Suggested actions

- [x] 4.1 Build proposals from a chosen action and pass them into the existing path after the AI's answer; verify with session tests that approval, effect question, money block and checks behave as for an AI step and that no request is sent
- [x] 4.2 Offer only fitting actions, with a name from the caption or column heading for reading; verify with component tests for a link, a button, a text, a form field, no caption and a name in use
- [x] 4.3 Tell the AI about these steps with the next instruction; verify with a turn test after two steps made without it

## 5. Words against element

- [x] 5.1 Compare words with captions as in design decision 5 and ask with both values; verify with tests for "Töö tüüp" against "Töö aeg", both captions named, none named, and a short caption
- [x] 5.2 Add the rule to the session prompt to ask with options when words and element disagree; verify with a prompt snapshot and a fixture from the cvkeskus session with personal data removed

## 6. Reading inside rows

- [x] 6.1 Add `target.item` with its validation, JSON Schema, approval text and diff; verify with tests for a step outside the repeat, a repeat without a list, use together with `within`, and unchanged existing fixtures
- [x] 6.2 Run the backend's workflow tests with a document that uses it; verify it is stored and returned unchanged
- [x] 6.3 Resolve such targets in the interpreter and page adapter, and keep a repeat on its page; verify with tests for a missing price in the second row, a disappeared item, two matches in one row, and one page load for 20 rows
- [x] 6.4 Find the rows from a picked field, add further fields, and end the repeat without loading the page; verify with session tests for a field outside the row and rows that cannot be told apart
- [x] 6.5 Write the loop and rows in `withRepeats`; verify that the document for "title and price of 20 products, 3 without a price" validates and gives the right 20 rows on the fake adapter

## 7. Trying, removing and loose ends

- [x] 7.1 Run an open repeat's steps on other items without downloads, rows or a stored version; verify with tests for the limits of 3 and 10, both results found early, a failing step, and deletion with the session
- [x] 7.2 Show the results per item and recommend trying before "Done with this item"; verify with component tests, and a privacy test that the next AI request holds numbers only
- [x] 7.3 Remove any step, with the steps after it where needed; verify with session tests for a single read, an opened page, a repeat's first step and a value in use
- [x] 7.4 Name loose ends at "That's everything"; verify with tests for an unused value, an open repeat, an untried repeat and nothing loose

## 8. Integration

- [x] 8.1 End to end: teach "open every ad, go on only if Töö tüüp contains osaline, save the address" by pointing only; verify that no AI request was sent before the end and that the rows are right
- [x] 8.2 Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, the extension build with `test:manifest` and `pnpm e2e`; verify all pass
- [ ] 8.3 Teach the cvkeskus.ee job and a price list on another real site by hand, once with a person who has not seen the builder; record AI turns (43 before), wrong elements and where they got stuck in `docs/soak-findings.md`

## Workflow follow-up

- Deploy the backend before releasing groups 4 to 7 (`docs/production-server.md`).
- Archive after `add-guided-builder`, `add-user-led-builder-steps` and `add-builder-conditions-and-paging`.
