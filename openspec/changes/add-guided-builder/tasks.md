## 0. Decision and sequencing

- [x] 0.1 Decision-log 024 written (amends 011: builder routes, hosted trial, retirement of routes C and D) and 025 (assumed trial cap values)
- [x] 0.1a Final Plan 2.10 and 2.13 get a pointer to 024
- [ ] 0.2 Phase 2 pilot findings reviewed for the step loop (which questions mattered, where recordings misled); adjust design decisions 2 to 4 before group 1 starts

## 1. Schema and drafting core

- [x] 1.1 `buildMode` field in `schema.v1.json` and the validator, with tests; regenerate the schema guide
- [x] 1.2 `packages/drafting`: guided turn format (one step | ≤3 questions | done), parser with id-only targets and refusal turns; fixture tests (unknown id, selector target, two steps in one turn, injected instructions in outline text)
- [x] 1.3 Outline-aware session prompt and edit prompt; check results and user rejections as turn inputs

## 2. Page outline and overlay (content script)

- [x] 2.1 Outline builder reusing `a11y.ts`, `mask.ts` and `deepQueryAll`: viewport first, 400-entry / ~24k-char cap, truncation note, "more"/"region" requests, cross-origin frames listed; jsdom tests (masking, password skipped, cap, shadow DOM)
- [x] 2.2 `id → element` map per outline; id resolution and `computeLocatorCandidates` handoff
- [x] 2.3 Overlay layer: closed shadow root, pointer-events none, three states, redraw on scroll, resize and mutation; test that page element styles are unchanged
- [x] 2.4 Pick mode: capture-phase interception, parent/child widening, Enter/Esc, stop button; e2e on the fixture portal (pointing at a Delete button does nothing)

## 3. Builder session (extension)

- [x] 3.1 `src/builder/` session state machine: goal, proposal, effect gate, run via interpreter, check, user confirm or reject, pick, done
- [x] 3.2 Effect classification before acting; approval for anything that is not navigation; data-sent hold; money-wording block
- [x] 3.3 Per-step checks without a model call (expected result, unique locator, no open effect question) and the one-line result
- [x] 3.4 Session log in recorder capture types; rejected steps dropped; draft through `recorder/draft.ts` with `origin: ai`, `buildMode: guided`
- [x] 3.5 Goal checks for done; standing questions; cold replay in a new tab via the readiness self-test; failure report back within the attempt limits
- [x] 3.6 Screenshot fallback with per-request consent and blanked field areas

## 4. Side panel

- [x] 4.1 Builder view: goal box, proposal card, approve, confirm or reject, "let me show you", questions, check line, attempt counter, "show what is sent"
- [x] 4.2 Edit view on an approved workflow: request box, continuation or whole-document change, change note, cold replay, approval leading with the diff
- [x] 4.3 Settings (schedule, notifications, late-run window, name) as direct controls with no AI call; test that no request is sent
- [x] 4.4 Route picker: own key and hosted only; trial state shown (unused, in progress with cost used, used); own-key per-provider guide with a test button

## 5. Hosted trial (backend)

- [x] 5.1 Migration: trial state per account (`unused`/`in-progress`/`used`, workflow id, cost to date); `ai_usage` purpose gains `build-step` and `edit` plus a trial flag
- [x] 5.2 Relay decision order: entitlement → trial (verified email, purpose, account cap, global daily cap) → trial-workflow repairs per month; `429 trial-capacity`; env values `AI_TRIAL_CAP_USD`, `AI_TRIAL_DAILY_GLOBAL_USD`, `AI_TRIAL_REPAIRS_PER_MONTH`
- [x] 5.3 Device reports the first approval of a trial-built version; server marks the trial used; enforcement switch off = allowed but recorded
- [x] 5.4 Tests: abandoned session keeps the trial, second workflow refused, edit refused, repair allowed until the monthly count, global cap refusal, modified client cannot bypass

## 6. Measurement

- [x] 6.1 Per-call usage rows (hosted ledger and device store): purpose, session, step index, tokens, cost, outline size; panel debug totals; pilot metrics report gains tokens per built workflow (median, 90th percentile)
- [ ] 6.2 Owner token test on the fixture portal and three pilot sites; confirm or replace decision-log 025's assumed trial cap values in a new entry; record whether step-by-step cost is acceptable

## 7. Release and retirement of routes C and D

- [ ] 7.1 Release criterion met: on the pilot's workflows, the builder, led by the user one instruction at a time, reaches a working workflow at least as often as record-then-draft, with no step run against the user's approval; recorded in the decision log
- [ ] 7.2 Remove route D from the panel and `packages/drafting`; the stand-alone recording entry leaves the panel (the inspect view stays)
- [ ] 7.3 Remove the connector's drafting tools and the share-recording upload; `CONNECTOR_ENABLED=false` refuses new authorizations; revoke connected apps with an email notice
- [ ] 7.4 Migration dropping `shared_recordings` after a 7-day notice; export and deletion code updated
- [ ] 7.5 Privacy policy, subprocessor list, store claims audit and reviewer notes (outline, overlay, pick mode; routes C and D gone)
- [ ] 7.6 End-to-end on the fixture portal with a scripted fake provider: first instruction → proposals (one rejected, one picked) → approval of a data-sending step → "That's everything" refused once → standing answers → cold replay fails once → revised draft passes → approval screen; plus a free-account trial path on the hosted relay
