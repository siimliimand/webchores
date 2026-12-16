# Tasks

Phase 3 "AI teaching" for groups 2 to 5, then the narrow piece of phase 5 "Write workflows" in groups 6 to 8. Conditions (2, 3), tabs (4, 5) and Google (6 to 8) can be released one after another.

## 1. Find out and decide first

- [ ] 1.1 Spike with a Google test project in real Chrome: get a `drive.file` token with `getAuthToken` (`identity` as an optional permission), pick a file on a web page of the same project, then add rows with the extension's token; also after a Chrome restart without a prompt, with two accounts, and with the access withdrawn. Record the results in `docs/decision-log.md`; if a picked file cannot be used, revise design decision 11 before group 7
- [ ] 1.2 Spike: two tabs in a background automation window, switching 30 times with the window behind others; verify that both pages load, draw and answer, and record the result in the decision log
- [x] 1.3 Add the decision-log entry amending 028, 036, 040 and the read-only rule, and update the invariant in `openspec/config.yaml` and Final Plan 2.19; verify all three name this change
- [x] 1.4 Add the owner's steps to `docs/owner-tasks.md` (Google project, consent screen, one client per extension id, verification, approval of the texts); verify each step says what it blocks

## 2. Conditions: schema and interpreter

- [x] 2.1 Add `not_contains`, `as`, `decimal` and `all`/`any` to `branch` with their rules; verify with tests for each refusal, unchanged fixtures and the JSON Schema parity test
- [x] 2.2 Write the shared number reader; verify with "1 299,00 €", "1,299.00", non-breaking spaces, negative numbers, ranges, and text without a number
- [x] 2.3 Evaluate several comparisons and number comparisons; verify with a table test over all operators, both joins and unreadable numbers
- [x] 2.4 Add `paths` with its rules (contiguous, no shared step, no nesting, values of one path afterwards); verify with one test per refusal
- [x] 2.5 Compute the step after a path from the document; verify with tests for both paths, an empty one, a path at the end of a repeat and of the workflow, and a resume inside a path
- [x] 2.6 Teach `render.ts`, `diff.ts`, approval text, repair and step renaming the new fields; verify with rendered-text, diff and rename tests
- [x] 2.7 Run the backend's workflow tests with a document that uses all new fields; verify it is stored and returned unchanged

## 3. Conditions: builder

- [x] 3.1 Widen `capture.condition` and read the old form; verify with a session saved before this change
- [x] 3.2 Condition card: comparison list, value, number reading with the decimal question, further comparisons, join, result per comparison; verify with session and component tests, including keyboard use
- [x] 3.3 Offer conditions outside a repeat; verify that a workflow with one leaves out the following steps and ends `succeeded` on the fake adapter
- [x] 3.4 Build the two paths: choice, open path, ending, way back, refusal to finish while one is open; verify with session tests for each scenario of the spec
- [x] 3.5 "Find one that goes this way" on the trying code; verify with tests for a hit on the fourth item, no hit, and that nothing is downloaded or saved
- [x] 3.6 Write paths into the document together with `withRepeats`; verify that a document with a repeat, a condition with both paths and common steps validates and runs both ways
- [x] 3.7 Step list with path blocks and removing a condition with its steps; verify with `stepList` and component tests
- [x] 3.8 Test run reports steps of the other path as skipped and names untested paths there and at approval; verify with self-test tests
- [x] 3.9 Widen the AI's condition answer, the check of the user's words for numbers, and the refusals; verify with parser tests, a prompt snapshot and session tests
- [x] 3.10 End-to-end test: items above and below a price, a different step for each, one common step; verify the saved rows and downloads

## 4. Tabs: schema, interpreter, host

- [x] 4.1 Add the `tab` step and its rules on every way through the document; verify with tests for an unopened tab, six tabs, a repeat and a path that end elsewhere, and a site outside the list
- [x] 4.2 Add the executor and `activeTab`; verify on the fake adapter that a switch does not reload and that an older saved state goes on in `main`
- [x] 4.3 Give the window manager named tabs, activate the tab inside the window and close all at the end; verify with window-manager tests that the window is never focused
- [x] 4.4 Ignore events of inactive tabs, and handle lost tabs and restarts as in design decision 8; verify with one recovery test per row of its table
- [x] 4.5 Sign-in, captcha, hand-over and repair capture use the active tab; verify with sign-in tests in a second tab
- [x] 4.6 Teach view, diff, approval and the recording comparison the `tab` step; verify with rendered-text and self-test tests

## 5. Tabs: builder

- [x] 5.1 "Open another tab…" from an address or an open tab, with the question for access to a new site, and "Go to …"; verify with session tests including a refused permission and that no AI request is sent
- [x] 5.2 Session keeps the tab of each step, follows the user's own switching, and returns to the right tab at the end of items and paths; verify with session tests
- [x] 5.3 Show tabs in the step list and which tab is being worked in; verify with component tests
- [x] 5.4 End-to-end test: a repeat in `main` that reads a value in a second tab for each item and goes on in `main`, then a third tab; verify the rows, and that closing the second tab leads to a continued run

## 6. Google: access and file

- [x] 6.1 Add `identity` as an optional permission, the client id as a build setting and the connection module; verify with the manifest test, and that a build without the id shows no Google choice
- [x] 6.2 Add `/google-file` to the web app and its own content security policy; verify with a backend test that every other page keeps the strict policy, and a page test that no request goes to our server
- [x] 6.3 Accept the picked file only from that page with a valid nonce; verify with tests for a wrong page, an old, reused and missing nonce, and a wrong file type
- [x] 6.4 Create a new Sheet or Doc, list a Sheet's sheets and read its first row; verify with tests against a fake Google server
- [x] 6.5 Store the choice per workflow and step, keep it out of backup, export, results and logs, and delete it with the workflow; verify with the existing exclusion tests
- [x] 6.6 Settings: connection state, disconnect with the list of workflows that use it; verify with component tests and that access is withdrawn at Google

## 7. Google: adding rows

Needs tasks 7.3 and 7.4 of `add-builder-conditions-and-paging`.

- [x] 7.1 Add `to`, `line` and number columns to `collect` with their rules; verify with validation, view and diff tests, including a refused file id
- [x] 7.2 Add to a Sheet: header, order of columns, text and numbers, batches with their id; verify with tests for other column order, a missing column, a formula-like text, 1,200 rows and a lost answer
- [x] 7.3 Add to a Doc: lines, batch id, changed text in between; verify with tests for an empty document, a lost answer and an edit at the same moment
- [x] 7.4 Wire it into the end of a run and into waiting rows, with retries by alarm; verify with one test per row of the table in design decision 14, a crash at each write, and "Stop everything"
- [x] 7.5 Allow Google's write addresses in one module only; verify with a test that fails when another module uses them, and that test, trial and replay runs never call it
- [x] 7.6 Destination choice on the row card and the workflow's page, the note on when rows are added, and the separate line at approval; verify with component tests
- [x] 7.7 End-to-end test against a fake Google server: collect in `main`, go on in a second tab, add to a Sheet; verify the sheet after a successful run, a failed run and a lost answer

## 8. Texts and disclosure

- [x] 8.1 Update privacy policy, terms, listing, reviewer notes, README and the first-run guide; verify with `docs/store/claims-audit.md` that each claim matches the build and "read-only" is said of websites
- [ ] 8.2 Extend `docs/security/review-2026-12.md` with the Google path (token, picker page, message, chosen file) and have it reviewed by a fresh reviewer; verify all findings are fixed or accepted in writing

## 9. Integration

- [ ] 9.1 Run `pnpm typecheck`, `pnpm lint`, `pnpm test`, the extension build with `test:manifest`, the thin build and `pnpm e2e`; verify all pass
- [ ] 9.2 By hand with a real Google account: ads filtered by type and price, different steps for both results, a value from a second tab, rows into a Sheet and a Doc, then a run with the connection off; record the result in `docs/soak-findings.md`

## Workflow follow-up

- Deploy backend and web app before releasing the extension (`docs/production-server.md`).
- Release the Google part only after Google's verification and task 8.1.
- Archive after `add-workflow-memory`, `add-builder-conditions-and-paging`, `add-point-first-building` and `add-pointing-led-steps`.
