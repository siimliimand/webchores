# Tasks

Phase 3 "AI teaching". Groups 2 and 3 come before the builder groups because the builder writes what they define.

## 1. Find out first

- [ ] 1.1 Spike in a real Chrome with the extension: pick a file from the side panel, store its handle, then read and write it from the offscreen document (a) at once, (b) after the side panel closed, (c) after the service worker stopped, (d) after a Chrome restart, (e) after "Allow on every visit" if Chrome offers it. Record the results in `docs/decision-log.md`; if (b) or (c) fails, stop and revise design decision 7
- [ ] 1.2 Add the decision-log entry for this change, amending 036 (chosen file, waiting rows) and 037 (result pages), and the pointer in Final Plan 2.10; verify both name this change

## 2. Schema

- [ ] 2.1 Add the `beside` locator class with rank 1 in schema, patterns and JSON Schema; verify with order, empty-caption and parity tests
- [ ] 2.2 Add `extract.optional` and `branch.ignoreCase` with the operator rule; verify that all existing fixtures still validate and the bad combinations are refused
- [ ] 2.3 Add `{{page_url}}` for `collect.values` and reserve the name; verify with tests for a `navigate` address, an input and a `set` of that name
- [ ] 2.4 Add `loop.pages`, the variable `<loop id>_page_url` and the rule on the way back; verify with tests for a missing limit, `over`, and a fixed return address
- [ ] 2.5 Teach `render.ts`, `diff.ts` and the approval text the new fields, including that non-matching items are skipped and the most pages and items; verify with rendered-text and diff tests
- [ ] 2.6 Run the backend's workflow tests against the new schema and add one document with all new fields; verify it is stored and returned unchanged

## 3. Interpreter and page adapter

- [ ] 3.1 Write the caption/value pairing as one shared function and resolve `beside=` with it; verify on fixtures for `dl`, table rows, sibling `div`s, a caption inside a paragraph, and two equal captions with different values
- [ ] 3.2 Implement optional reads, the "missing on every item" rule and case-insensitive comparison; verify with tests for one missing of 30 and all missing of 30
- [ ] 3.3 Clear the body's variables at each item; verify with a test where the second item has no value
- [ ] 3.4 Implement result pages in `eachItemExecutor` for both forms with the outcomes of design decision 1; verify each row of its table, the ignored `rel="next"` and a disabled control by tests
- [ ] 3.5 Keep page, visited addresses and item in the saved state, and limit test runs to three items on two pages; verify with a resume test on page 7 and a trial test
- [ ] 3.6 Run 1,000 items over 34 pages against the fake adapter; verify the run state stays under 2 MB and record the size in design.md, shortening log entries of passed items if it does not

## 4. Locators and outline

- [ ] 4.1 Drop candidates whose `id`, `name` or `data-*` value is generated (`isGeneratedId` already covers CSS paths); verify with two loads of one list fixture and with `item-1069429` kept
- [ ] 4.2 Add `caption` entries to the outline without their values, last under the size cap; verify with privacy tests that neither the entry nor its nearby text holds the value

## 5. Answers the AI can give

- [ ] 5.1 Extend the contract and parser with `condition`, `row` and `nextPages`, and with options on questions; verify with parser tests for each form and each refusal
- [ ] 5.2 Require a unique name on `extract`, remove the contradiction about `value`, and take the screenshot request out; verify with parser tests and a prompt snapshot
- [ ] 5.3 Update the session prompts: when to use each form, options in the question's language, never claim a saved file; verify with a fixture built from the cvkeskus session with personal data removed

## 6. Builder session

- [ ] 6.1 Condition: read, compare, card, editable text, text-from-the-user check, one log step, and only the match result to the AI; verify with session tests including a non-matching item and no open repeat
- [ ] 6.2 Row: columns from confirmed reads and the page address, goal kind `row`, no automatic `collect` beside it; verify with session and `repeat.test.ts` tests
- [ ] 6.3 Result pages: derive link or number form, open page 2, count, confirm, return to page 1; verify with tests for a numbers-only pager, a missing list and an unchanged address
- [ ] 6.4 Write conditions, rows and pages into the document in `withRepeats`; verify that the document for the proposal's job validates and runs on the fake adapter with the right rows
- [ ] 6.5 Download evidence with the permission asked at the first proposal; verify with tests for a real download, a blob, no download and a declined permission
- [ ] 6.6 Remove the last step, and the notice when an instruction added nothing; verify with session tests including a step that opened a repeat

## 7. The chosen file

- [ ] 7.1 Store handles per workflow and step in IndexedDB, delete them with the workflow, keep them out of backup and export; verify with store tests and the existing exclusion test
- [ ] 7.2 Check and append in the offscreen document (empty, header order, separator, UTF-8, 2 MB, known keys, unchanged earlier bytes); verify with tests that compare the bytes before and after
- [ ] 7.3 Wire it into the end of a run with waiting rows; verify with tests for lost access, deleted file, renamed column, and that a Downloads file still fails as before
- [ ] 7.4 Show waiting rows on the workflow's row and by the badge, with one button that allows access and writes; verify with component tests and that a second press adds nothing

## 8. Side panel

- [ ] 8.1 File choice (create, choose existing, Downloads) on the row card and on the workflow's page; verify with component tests including a closed dialog and a file that does not fit
- [ ] 8.2 Select for questions with options, "Choose…" first and "Another answer…" with a text box; verify with component tests for keyboard use, labels and disabled sending
- [ ] 8.3 Cards for condition and result pages, "Remove last step" and the nothing-added notice; verify with component tests

## 9. Integration

- [ ] 9.1 Add a fixture site with 2 pages of ads, new ids on each load, a numbers-only pager, a broken `rel="next"` and one ad without "Töö tüüp"; teach and run the proposal's job end to end; verify the saved rows are exactly the matching ads (the file dialog is replaced by a test handle)
- [ ] 9.2 Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, the extension build with `test:manifest` (no new permission) and `pnpm e2e`; verify all pass
- [ ] 9.3 Teach the job by hand on cvkeskus.ee with a chosen file, then run it; verify the rows against the site and add what was learned to `docs/soak-findings.md`

## Workflow follow-up

- Deploy the backend before releasing the extension (`docs/production-server.md`).
- Archive after `add-guided-builder`, `add-user-led-builder-steps` and `add-workflow-memory`.
