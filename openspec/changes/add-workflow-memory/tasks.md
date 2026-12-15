# Tasks

Each task is done when the named tests pass together with `pnpm typecheck` and `pnpm lint`.

## 1. Schema package

- [x] 1.1 Add `remember` to inputs and the `collect` step to `schema.ts`; regenerate the JSON Schema; verify with `schema.test.ts` and new parity corpus entries
- [x] 1.2 Add the validation rules for remembered inputs, `collect`, columns, key and file path; verify with one `validate.test.ts` case per scenario in `specs/workflow-schema`
- [x] 1.3 Make the catch-up policy `latest` for remembered inputs and let `resolveInputs` take stored values (override, then stored, then default); verify with `catchUp.test.ts` and `interpolate.test.ts`
- [x] 1.4 Add plain-language sentences, diff entries and readiness rules for both features; verify with `render.test.ts`, `diff.test.ts` and `readiness.test.ts`
- [x] 1.5 Add a decision-log entry (memory declared on inputs, whole file rewritten, Downloads only); verify it names its revisit trigger

## 2. Interpreter

- [x] 2.1 Extend the `readRows` port with columns (header, locators inside the row, text or link) in the adapter interface and the fake adapter; verify with fake adapter tests
- [x] 2.2 Add the `collect` executor with `collectPending` on the run state, cleared by `startRun`; verify list, table, `values`, loop and restart cases in `executors.test.ts`
- [x] 2.3 Handle an empty list (`stop`, `accept`), a missing list and a column missing in all rows; verify codes, `pauseSchedule` and the page-changed marker in tests

## 3. Extension: storage and file

- [x] 3.1 Add the memory store: values, collections, merge with key and columns, limits and the 90% warning; verify with unit tests, including a full collection that loses nothing
- [x] 3.2 Add the CSV writer: UTF-8 mark, quoting, separator, formula protection; verify by reading its output back in unit tests for both `file-capture` requirements
- [x] 3.3 Let `saveCapturedFile` use `uniquify` for per-run files; verify with `downloadsSaver` tests
- [x] 3.4 Implement the column reader in the page; verify with fixture tests for a table and for product cards
- [x] 3.5 Remove memory when a workflow is deleted, and keep it out of backup and export; verify with `keys-exclusion.test.ts` and a deletion test

## 4. Extension: runs

- [x] 4.1 Resolve remembered inputs at run start and mark values set by the user; verify two queued runs read pages 7 and 8, and an on-demand override does not move the value
- [x] 4.2 Hold a second run of a workflow with memory while one is active or waiting; verify another workflow still starts and diagnostic runs are not held
- [x] 4.3 End a successful run in the order merge, file, single commit; verify a failed save, a full collection, a failed storage write, and a worker stop before and after the file is written
- [x] 4.4 Keep rows out of run history, logs and the outbox, and skip the commit for diagnostic runs; verify with the existing no-leak tests extended to `collect`
- [x] 4.5 Request the `downloads` permission at approval for `collect` steps; verify in the permission tests

## 5. Side panel

- [x] 5.1 Show memory on the approval screen: what is remembered, the file, lost manual changes, where a new version continues or starts again; verify with `approval-logic.test.ts`
- [x] 5.2 Show the next value and collections on the workflow's page, with set, reset, save again and clear; verify with component tests, including the disabled state during a run
- [x] 5.3 Show a trial's rows in the trial confirmation; verify with a component test
- [x] 5.4 Prefill the on-demand form with the stored value; verify with `onDemand.test.ts`

## 6. Drafting

- [x] 6.1 Teach the drafting guide both features with one full example, and regenerate the schema guide; verify with `packages/drafting` tests that the example validates
- [x] 6.2 Verify that a connector draft with `collect` passes backend validation in a backend test, and note the release order in `docs/production-server.md`

## 7. Integration

- [x] 7.1 Add a fixture shop with numbered pages of product cards and an empty page after the last; verify it loads in the fixture server
- [x] 7.2 Add Playwright runs: two runs give one file with both pages, a failed run repeats its page, a Chrome restart doubles nothing, and the last page pauses the schedule; verify with `pnpm e2e`
- [ ] 7.3 Run one real workflow for three days on a site chosen with the owner and record the result in `docs/soak-findings.md`
