## 1. Shared schema

- [x] 1.1 Add `target.within` (`role`, `containsText` with placeholders) to the zod schema and the generated JSON Schema; render it in plain language
- [x] 1.2 Add `trigger.earlyCheck` (boolean, default true); render it on the approval screen
- [x] 1.3 Validation: reject an `idempotencyKey` whose placeholders name no input with a time-relative default, with a named error
- [x] 1.4 Unit tests: `within` validation and rendering, key rule (accepted `statement:{{month}}`, rejected `report:{{account}}` and a key with no placeholders), parity test documents updated

## 2. Interpreter

- [x] 2.1 Locator resolution counts visible matches; more than one is an ambiguity result naming the locator and count; no fall-through to later locators
- [x] 2.2 Apply uniqueness to acting steps and single-value `extract`/`assert`; list `extract` requires a unique container
- [x] 2.3 Resolve `within`: exactly one container, then locators inside it
- [x] 2.4 Implement `onFailure.then`: `stop` (default) and `pause_and_notify` (run fails, schedule paused)
- [x] 2.5 Engine and jsdom tests: table with a link per row fails without `within` and picks the right row with it; ambiguous container; each `then` value

## 3. Scheduler and on-demand runs

- [x] 3.1 Store `enabledAt` per schedule on approval, restore, import and resume; catch-up ignores due times before it
- [x] 3.2 Pending occurrences run with the version current at start; a changed trigger applies to due times after its approval
- [x] 3.3 Paused-schedule state in the side panel with a resume action (sets `enabledAt`)
- [x] 3.4 On-demand input form prefilled with the next occurrence's values; re-run confirmation when the key already succeeded, recorded as `rerun`
- [x] 3.5 Fake-clock tests: restored `each` workflow does not fetch backwards; pause and resume; version change with a pending occurrence

## 4. Sign-in early check

- [x] 4.1 Early-check timing: first service-worker start on the due day at or after 06:00 in the workflow timezone, or 06:00 if running; once per site per day; skipped if the due time comes first; outside the site cap
- [x] 4.2 Honour `trigger.earlyCheck: false`; onboarding text for single-session sites
- [x] 4.3 Tests: Chrome started at 05:30 and 09:00; two workflows on one site checked once

## 5. One device per schedule

- [x] 5.1 Backend: one owning device per workflow schedule; registration by another device moves ownership; contact responses list withdrawn workflows
- [x] 5.2 Extension: approval screen names the current owning device; a withdrawn workflow's local schedule is disabled with a side-panel notice
- [x] 5.3 Backend flags a result from a non-owning device as a duplicate-device run
- [x] 5.4 Integration tests: restore on a second device moves the schedule; old device withdraws at next contact

## 6. Notices

- [x] 6.1 Count successful runs per approved version; send success notices for the first two only, unless turned on per workflow
- [x] 6.2 Failure, sign-in and missed-run notices unaffected; tests for each

## 7. Before the soak

- [x] 7.1 Re-validate `workflows/soak/`: fix keys, add a `within` scope to the monthly workflow
- [x] 7.2 Add the drills to `add-core-runner` 10.4: link-per-row table on the fixture portal, second paired device, deleted alarm on a running Chrome
