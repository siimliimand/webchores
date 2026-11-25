## Why

The product contract is specified (ten capability specs), but nothing runs. Phase 1 of the implementation plan needs the core runner: the engine that executes hand-written Fetch workflows on a local schedule, handles sign-ins, captures files, reports every run, and is backed by a minimal server that catches missed runs. This is the work the phase 1 gate measures — three real Fetch workflows running on schedule for two weeks with no silent failure — and everything later (recorder, AI teaching, pilot) builds on it.

## What Changes

- Add a pnpm monorepo: `packages/workflow-schema` (shared JSON Schema + types + plain-language renderer), `packages/interpreter` (pure step engine with an injectable page adapter), `apps/extension` (WXT, Manifest V3), `apps/backend` (API + PostgreSQL), `fixtures/` (local test sites).
- Implement the interpreter as a resumable, event-driven state machine with ranked locator resolution, expected-result checks, `onFail` policies, a restart-safe run queue, and read-only enforcement.
- Implement local scheduling on `chrome.alarms` with due times, late-run windows, catch-up on Chrome start, keep-awake during runs and a per-site rate cap.
- Implement the sign-in flow: session check, pause-and-save, badge + email request, bring-window-forward action, resume from the paused step, and the morning early check with grouped sites.
- Implement the `download` step with all three capture methods, `saveAs` interpolation, MIME/size checks, and the `save_page` step.
- Implement run logging with explicit terminal states, offline result queueing, the side panel status view, the toolbar badge and the kill switch.
- Add the minimal EU-hosted backend: account + device pairing (with TOTP two-factor), workflow backup/restore, run-result ingest, expected-run schedule, missed-run detection and reconciliation, transactional email.
- Author the three soak-test Fetch workflows by hand as JSON (no recorder yet) and run the two-week soak with disruptive drills.
- Out of scope, later changes: the production recorder, the Web Store thin build and submission, AI drafting/repair, Watch workflows, billing, write steps.

## Capabilities

### New Capabilities

(none — the product contract already exists as the ten baseline specs)

### Modified Capabilities

- `workflow-schema`: adds cross-end parity — extension and backend MUST validate workflow documents against the same schema artifact, so a document rejected by one end is rejected by both.
- `workflow-interpreter`: adds restart-safe queueing (queued runs survive Chrome restarts and extension updates) and testability (the step engine runs against fixture pages through an injectable adapter, without a live browser).
- `run-scheduling`: adds schedule persistence — alarms MUST be recreated from stored schedules after Chrome restarts and extension updates, so no scheduled occurrence is lost.
- `device-sync`: adds persistence of the version 1 data objects (account, device, workflow, workflow_version, run, step_log) in PostgreSQL, and monitored email delivery for missed-run and sign-in notices.

## Impact

- New code: the four workspace packages/apps above; no existing code exists yet.
- Backend: new PostgreSQL database (EU region), new HTTPS API, transactional email sender on the product domain.
- Extension: new MV3 extension in the user's normal profile with the permission set from Final Plan section 2.6 (no `debugger`, no `notifications`/`tabs`/`tabGroups`/`webNavigation`).
- CI: typecheck + unit tests + schema parity test on every push.
- No changes to Web Page Downloader.
