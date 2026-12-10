## 1. Interpreter and run states

- [x] 1.1 Check that the step log records the matched element's role and accessible name on success; add it if absent (`packages/interpreter`, extension adapter), with tests
- [x] 1.2 Classify page-changed failures (`not-found`, `ambiguous`, `list-missing`) on the step result; other failures unchanged; unit tests per kind
- [x] 1.3 Host: a page-changed failure → `ask-human` waiting with reason `page-changed`, keep the automation tab, and store the failure-time masked snapshot; expiry at the late-run window; ingest accepts the reason value

## 2. Repair core

- [x] 2.1 `packages/drafting/src/repair.ts`: repair prompt builder (document, failed step, failure, locator log, masked snapshot capped at 60 KB, notes) and answer check (full document, version + 1); fixture answers including injected page text and a scope-widening answer
- [x] 2.2 `canSelfApply()` per design decision 3 (single target diff, unchanged permissions, effects, inputs, trigger and cases, unique match with the same role and name, read-only expect dry check, test cases pass); fixture tests for every failing condition

## 3. Extension flow

- [x] 3.1 `src/repair/session.ts`: snapshot (live, or re-navigate read-only to the failed step, falling back to the stored snapshot), provider from the user's drafting route, attempt limits shared with drafting
- [x] 3.2 Accepted repair (self-applied or approved) restarts the occurrence from step one with the new version; a self-apply lowers the autonomy level, writes a change-log entry with a generated change note, and adds the notice line
- [x] 3.3 Hand-over: single-step recorder capture in the automation window → draft version (role and name locator first; otherwise sent into the repair prompt)
- [x] 3.4 Chronic counter (`repairFailures`), with a pause at 2 (`repair-exhausted`), a "record again" prompt, and a reset on a clean run
- [x] 3.5 Side panel `RepairView`: what changed, the proposal's diff, apply/approve, do it myself, stop; one mount line in `App.tsx`
- [x] 3.6 Watch: a broken page offers repair; an accepted repair resumes the schedule and keeps the seen items

## 4. Integration and verification

- [x] 4.1 Fixture portal: a "changed" copy of a statements page (class renamed; button renamed; row layout changed) for each path
- [x] 4.2 End-to-end with a scripted provider: renamed class → self-applied → restart succeeds; renamed button → draft → approve → restart; two failed repairs → paused
- [x] 4.3 Write provenance `repair` with `autoApplied` on repaired versions (needs `add-launch-metrics` task 1.1)
- [x] 4.4 Store claims audit and reviewer notes: repair proposals are data validated on the device; no AI at run time
