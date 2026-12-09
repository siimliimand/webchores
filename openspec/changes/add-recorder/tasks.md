## 1. Recording document

- [x] 1.1 Define the recording document in `packages/workflow-schema`: steps in schema-1 vocabulary plus capture metadata (locator candidates, nearby text, accessibility context, data-sent flag, note, placeholder references), with validation
- [x] 1.2 Unit tests: a captured recording validates; unknown step types are rejected

## 2. Capture

- [x] 2.1 Recording session UI in the side panel: start, stop, cancel; badge state; permission check per origin before capture begins
- [x] 2.2 Capture content script per frame: click, type, select and check events, shadow-DOM walk, aggregation through the service worker into the recording store
- [x] 2.3 Compute every locator candidate class per target, stored in ranked order (role and name, label, attributes, nearby text, CSS path, position)
- [x] 2.3a Flag every locator candidate that matches more than one element at capture time, and propose a `within` scope (the row or list item containing the target) so the draft does not depend on the first match (`harden-run-correctness`)
- [x] 2.4 Capture per-element accessibility context (computed role, accessible name, nearby text) for the elements involved
- [x] 2.5 Data-sent detection: main-world observer for fetch, XHR, beacon and form submission during recording; flag stored per step
- [x] 2.6 Typed notes per step during recording
- [x] 2.7 Placeholder masking before storage: typed placeholders, mapping in a separate device-only store, password fields skipped entirely
- [x] 2.8 Input marking: mark a captured value as changing; the step's value becomes a named placeholder and the recording declares the typed input
- [x] 2.9 One masked screenshot only when the user agrees and the structure is ambiguous
- [x] 2.10 Suspend capture on sign-in pages (runner's sign-in signals): no steps, no values, username included; insert a post-sign-in page check with `onFail: request_sign_in` into the draft

## 3. Effect classification

- [x] 3.1 Effect question after recording: once per action that flagged data sent — does it change anything, or only show results?; store the answer with the step
- [x] 3.2 Show the effect answers in the plain-language view and the approval screen
- [x] 3.3 Money-moving wording (pay, transfer, place order, confirm payment; extendable list in the extension) forces `write` and removes the read-only answer; unit tests on the fixture portal

## 4. Replay and draft

- [x] 4.1 Replay a recording as an on-demand `replay` run through the real queue and interpreter, with a per-step report view (locators matched, checks passed) — gated on `add-core-runner` task groups 2 and 3
- [x] 4.2 Refuse replay of any recording whose steps are not all read-only
- [x] 4.3 Create a draft workflow version from a recording on the device
- [x] 4.4 Inspect view (developer and pilot flag): recording and draft side by side for hand-finishing
- [x] 4.5 Delete recordings with their workflow; keep recordings local, with no upload path in this change

## 5. Tests

- [x] 5.1 End-to-end on the fixture portal: record, then replay passes; drifted fixture triggers the fallback warning path
- [x] 5.2 Password-field test: typing a password produces no step and no stored value
- [x] 5.2a Sign-in-during-recording test on the fixture portal's expiring session: the sign-in pages leave no step and no value, and the draft starts with the sign-in check
- [x] 5.3 Masking test: only placeholders and structure are stored; the mapping store is read by no export or sync path
- [x] 5.4 Re-author one soak workflow from a fixture-portal recording as the pipeline proof
