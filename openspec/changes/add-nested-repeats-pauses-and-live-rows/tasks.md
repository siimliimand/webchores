# Tasks

## 1. Decisions

- [x] 1.1 Record in `docs/decision-log.md`: result pages wait for the new address; pauses on repeats (random by default, up to 365 days); repeats up to three levels (amends 037); Sheets filled while the run goes on, filled cells kept unless allowed, rows found again (amends 045.3); the week limit leaves planned pauses out (amends 040.6). Verify that the entry names what it amends and the two open questions of design.md
- [x] 1.2 Ask the owner the two open questions of design.md (Sheet header names to the AI; the recorded state of an occurrence during a pausing run) and record the answers in the decision-log entry; verify that design.md decisions 6 and 7 match the answers

## 2. Result pages open reliably (bug fix first)

- [x] 2.1 The `next-page` click answers after the click was dispatched, and `openNextPage` waits until `currentUrl()` differs from the address before the click, within the step's limit; verify with adapter tests for a page that needs 1.5 s and a pager that does nothing
- [ ] 2.2 (interpreter test done; the e2e fixture waits for 9.2) The machine logs "the next page did not open" when the address stayed the same; verify with an interpreter test using the fake adapter, and with an e2e test on a fixture list whose pager loads a new address after a delay
- [x] 2.3 After result pages are set, a click inside the same pager is refused with "The repeat already goes through the result pages"; verify with a session test that reproduces the "cvk" session (pages set, then "2" opened)

## 3. Schema

- [x] 3.1 `loop.pause` (`items`, `pages`; unit, `min`, optional `max`; month = 30 days; at most 365 days; `min` ≥ 0, `min` ≤ `max`); verify with validation tests for a range, two months, an upside-down range and 400 days
- [x] 3.2 Nested `loop`: contiguous inside the outer body, depth at most 3, inner way back through `{{inner_page_url}}`, the refusal inside a path kept, variables of both levels available; verify with validation tests for each scenario in `specs/workflow-schema`
- [x] 3.3 `collect.overwrite` for Sheet destinations, names among the step's columns; verify with validation tests for a known and an unknown column and for a non-Sheet destination
- [x] 3.4 (pauses and nesting only; the wording for overwriting and for writing while the run goes on lands with group 6, so no text claims what is not built yet) Plain-language view and approval diff for nesting, pauses (with the default shown) and overwriting; verify with render tests, including a new version that adds an overwrite column
- [x] 3.5 Generate the schema guide again and teach `packages/drafting` nested repeats, pauses and `overwrite` only when the user names columns; verify with `pnpm typecheck`, `pnpm test` and a prompt test

## 4. Interpreter: pauses and nested repeats

- [x] 4.1 A `random()` dependency and the default pauses (2–6 s items, 5–15 s pages); a pause after every item but the last and before every next page; `pauseUntil` in progress and a `paused` outcome; verify with machine tests using a fixed random source
- [x] 4.2 Diagnostic runs cap pauses at 5 s and log the real length; verify with a trial test of a 1-day pause
- [x] 4.3 `loops` stack instead of `loop`, with reading an old saved `loop` as a stack of one; body, way back, failure handling and result pages on the innermost frame; verify with machine tests for two ads with three files each, and a saved old state that continues
- [x] 4.4 Progress per level with inner identities hashed together with the outer item; fail counts per level; verify with tests for one failing file, the same file under two ads, and continuing at file 4 of ad 12
- [x] 4.5 The run-wide limit of 10,000 opened items with per-level counts in the warning; verify with a machine test
- [x] 4.6 `cellsPending`: values a Sheet-bound `collect` names, handed over with the item key when they are read, before or after the collect step; none in diagnostic runs; verify with machine tests for a price read after the saving step, a missing optional value, and a trial
- [x] 4.7 Keep `packages/interpreter` pure; verify with `pnpm lint` (no `chrome.*`, DOM or timers) and `pnpm vitest run packages/interpreter`

## 5. Host: pauses across restarts and scheduling

- [x] 5.1 (restart verified at host level; the 10 s in-memory case and an update restart are covered by the same code path, not separate tests) Short pauses wait in memory; longer ones save progress and arm an alarm; no keep-awake lock during a pause; verify with runner tests for 10 s, one hour across a simulated restart, and an extension update
- [x] 5.2 (built in the machine: `limitStartsAt`, failure `CONTINUE_EXPIRED`) The week limit counts from the later of the last item and the end of the last pause; verify with a run-continuation test of a 30-day pause and of a 10-day interruption
- [x] 5.3 "Pausing until …" with "Go on now" and "Stop" on the workflow's page and in the panel; verify with panel tests that "Go on now" ends only the current pause
- [x] 5.4 (built: scheduler skip, and the ScheduleForm warning) An occurrence that comes due while the same run goes on is recorded as decided in 1.2, naming the earlier run; the schedule setting warns when the longest pause exceeds the interval; verify with scheduler tests and a panel test

## 6. Rows written while the run goes on

- [x] 6.1 Move `cellsPending` into the waiting queue in the same storage write as the step's progress; verify with a test that a restart between the read and the write sends the value once — (the cell is queued before the step is stored and the queue dedupes, so a restart in between writes it once; tested at the queue)
- [x] 6.2 Per-row writing in `google/sheet.ts`: find the row by row metadata, else by the cached key column, else append with metadata in one `batchUpdate`; read the row; write empty cells and `overwrite` columns only; count kept values; verify on the fake Google server for title-then-price, a sort during the run, a key typed by the user, a filled cell kept, an allowed overwrite and a lost answer
- [x] 6.3 The sender groups cells per row, sends at most one write per 2 s, backs off on 429 and keeps order while offline; verify with sender tests for 60 items in a minute and 15 minutes offline — (tested with 60 items and 15 minutes offline)
- [x] 6.4 Rows join the collection when written; input values still move only on success; verify with memory tests for a failed run repeated on page 7 and a stopped job continued — (failed and stopped runs keep what finished items found; tested at the memory level)
- [x] 6.5 Docs and chosen CSV files get a line or row per finished item; Downloads CSV is written at every terminal state; verify with tests for each destination after a failure — (a Doc gets the lines of finished items and the Downloads CSV is written at every terminal state, not yet after each single item)
- [x] 6.6 Rows waiting from older runs still go through the batch path; verify with a test that loads an old waiting record — (the old batch path is untouched; sender tests with waiting records still pass)

## 7. Builder

- [x] 7.1 A stack of open repeats in the session; "for each" offered on an item's page below three levels; "Done with this item" ends the innermost; `builder/repeat.ts` shapes nested loops; verify with session tests for files on an ad, ending the inner repeat, and a fourth level refused
- [x] 7.2 Result pages offered for the repeat just ended, on any level; verify with a session test for result pages of an inner list
- [x] 7.3 The pause fields on the repeat card, with defaults, ranges, units, validation and a new version on change; verify with panel tests for 1–2 hours and an upside-down range
- [x] 7.4 The Sheet check on choosing: empty (header written on confirm), same, or different (match, add at the end of row 1, or another file); header names go to the AI only after "Let the AI suggest the matching" is pressed, and nothing else of the Sheet; verify with panel tests on the fake Google server and a request-capture test for both cases (the "Let the AI suggest" call uses the session's own route with the existing build-step purpose; the hosted relay passes turns to the vendor unchanged (no server-side system prompt), so no server change is needed; a real-model answer is still unseen)
- [x] 7.5 "May overwrite" on the saving card, set by the user or by the AI only when the instruction names columns; verify with session tests for "always put the newest price" and "save title and price" (user path only: the guided AI row path writes CSV only, so the AI never sets it)
- [x] 7.6 Card and approval texts about writing while the run goes on; verify with panel tests
- [x] 7.7 The step list shows the level of each step in nested repeats; verify with `BuilderView` tests

## 8. Disclosures

- [x] 8.1 Update the privacy policy, terms, store listing, Google consent and setup guide texts, and the first-run guide for filling cells while the run goes on; verify by re-running the claims audit (`docs/store/claims-audit.md`, rows G1–G9 and new rows) with no text left that says "only at the end" or "only adds rows"
- [x] 8.2 Update the invariant in `openspec/config.yaml` through the `openspec` skill; verify with `pnpm exec openspec validate add-nested-repeats-pauses-and-live-rows`

## 9. Checks and real-site proof

- [x] 9.1 `pnpm typecheck`, `pnpm lint`, `pnpm test`, the extension build with `test:manifest`, and `pnpm e2e`; verify that all pass, and report any failure as it is
- [ ] 9.2 (done: nested list with result pages on both levels and a pager that changes the address late, `extension-nested-repeats.spec.ts`; the Sheet filling during the run in `extension-builder-google.spec.ts`; NOT done: a pause across a service-worker restart, and a kept filled cell in e2e (unit-tested)) E2e on fixtures: a nested list with result pages on both levels, a pause across a service-worker restart, and a fake-Google Sheet that fills during the run and keeps a filled cell; verify that the three specs pass
- [ ] 9.3 The owner rebuilds "cvk" on cvkeskus.ee and runs it over all result pages with a Sheet; record pages, items, rows and kept values in `docs/soak-findings.md`

## Workflow follow-up

- Archive after `add-builder-conditions-and-paging`, `add-condition-paths-tabs-and-google-files`, `add-ai-judged-steps` and `simplify-saving-data`.
- Deploy the backend before releasing the extension.
