# Tasks

## 1. Proof with a real Google account

- [ ] 1.1 With the owner's account and the built extension: pick an existing Sheet on `/google-file`, read its header and add a row with the extension's access, also after a Chrome restart; verify by recording the result in `docs/decision-log.md`, and drop "existing Google Sheet" from this change if it fails
- [x] 1.2 Record the decision in `docs/decision-log.md` (amends 045, detail d); verify that it says why the choice moves to the card

## 2. Rows for each run

- [x] 2.1 Reserve `run_date` in the schema and generate the schema guide again; verify with validation tests for use in a row, in a Doc line, and as a forbidden input or read name
- [x] 2.2 Fill `run_date` from the run's start; verify with interpreter tests for midnight and for a run that goes on after a pause
- [x] 2.3 No key for a row outside a repeat; verify with a run test that three runs with the same values give three rows, and that a repeat still skips ads it has seen

## 3. File and columns

- [x] 3.1 The slot for a session's choice, copied when the draft is stored and removed when the session stops; verify with tests for renumbered steps, a restart of the worker, and a stopped session
- [x] 3.2 `columns` in the choice, used by `addRowsToSheet` and for waiting rows; verify with tests on the fake Google server for matched names, an old choice without a map, a missing column, and a later match
- [x] 3.3 Suggestions for columns; verify with tests for case, accents, separators, no match and two columns with one name
- [x] 3.4 Create a Sheet with its header; verify on the fake Google server that the first run adds rows below it and writes no second header
- [x] 3.5 The Excel explanation on `/google-file`; verify with a web test

## 4. The "Save data" card

- [x] 4.1 The `saving` state with its messages, and columns offered by repeat and path; verify with session tests inside a repeat, outside one, and for a value of an ended repeat
- [x] 4.2 "Save data" with the note about values not saved, replacing "Save a row for each item"; verify with panel tests for nothing read, one value read, and all values saved
- [x] 4.3 Where and which file, with connecting Google from the click; verify with panel tests for each choice, a refused consent, a closed file page, and a build without Google
- [x] 4.4 Ticks, matching and the example row as components shared with the workflow's page; verify with panel tests that confirming waits for a file and for every ticked value's column
- [x] 4.5 Create the new Sheet on confirming; verify with tests that a cancelled card creates nothing and a failed creation keeps the card
- [x] 4.6 Open the card again to change the step, and move it behind a value read later; verify with session tests for a value in the same repeat, in a path and in another repeat
- [x] 4.7 The AI names "Save data" when asked to save; verify with a prompt test, and with a session test that no request holds a file or column name of the Sheet
- [x] 4.8 Screenshots of the card at 320 px, light and dark; verify that nothing is cut off

## 5. Whole flow

- [x] 5.1 Approval names the chosen file and no longer asks for it; verify with a panel test
- [x] 5.2 End-to-end tests against the fake Google server: a list into a new Sheet, a list into an existing Sheet with other column names, and one value with the date on two runs; verify with `pnpm e2e`
- [x] 5.3 Check help, privacy and store texts for how saving works; verify with the claims audit
- [x] 5.4 Run typecheck, lint, all unit tests, the extension build and its manifest test; verify that all pass
- [ ] 5.5 By hand with the owner's account: build a workflow that saves to a Sheet without reading any instructions; verify by noting every place of doubt in `docs/soak-findings.md`
