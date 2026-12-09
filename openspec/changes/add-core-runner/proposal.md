## Why

The product contract is specified (the baseline capability specs), but nothing runs. Phase 1 of the implementation plan needs the core runner: the engine that executes hand-written Fetch workflows on a local schedule, handles sign-ins, captures files, reports every run, and is backed by a minimal server that catches missed runs. This change delivers the soak half of the phase 1 gate (three real Fetch workflows running on schedule for two weeks with no silent failure), and everything later (AI teaching, pilot) builds on it.

## What Changes

- Add a pnpm monorepo: `packages/workflow-schema` (shared validator, types, generated JSON Schema, occurrence computation, plain-language renderer), `packages/interpreter` (pure step engine with an injectable page adapter), `apps/extension` (WXT, Manifest V3), `apps/backend` (API + PostgreSQL), `apps/web` (minimal web app), `fixtures/` (local test portal), `workflows/soak/` (hand-authored workflows).
- Implement the interpreter as a resumable, event-driven state machine: ranked locator resolution, expected-result checks, `onFail` policies, read-only enforcement, and executors for every schema 1 step type except `compare` (Watch, later change).
- Close the gaps the review found in the run model: waiting runs yield the queue, runs stay inside approved sites, stalled steps time out, interrupted runs restart at most twice, permissions are requested at approval and verified at run start.
- Implement local scheduling on `chrome.alarms`: due times, late-run windows, per-occurrence catch-up with inputs resolved against the scheduled due time, keep-awake during runs, per-site rate cap.
- Implement the sign-in flow: session check, sign-in detection that tells a signed-out page from a broken one, pause-and-save, one request per site (badge, side panel, email), bring-window-forward, resume, early check on each due day.
- Implement the `download` step with all three capture methods, `saveAs` into a Downloads subfolder with overwrite, MIME/size checks, and the `save_page` step.
- Implement the on-device workflow store with versions and approval records, the approval screen, and a file-import command behind a developer flag.
- Implement run logging with terminal and waiting states, offline result queueing, the side panel status view, the toolbar badge and the kill switch.
- Add the minimal EU-hosted backend and web app: accounts with TOTP two-factor, device pairing, workflow backup/restore, schedule registration, run-result ingest, missed-run detection and reconciliation, transactional email, 30-day run-log retention.
- Author the three soak-test Fetch workflows by hand as JSON and run the two-week soak with disruptive drills.

Out of scope:

- Parallel changes in phase 1 (not sequenced after this one): the Web Store thin build and submission (implementation plan M3.3, needs task group 4 of this change), and the production recorder with effect classification (M3.1 to M3.2, needed by the phase 2 pilot).
- Later phases: AI drafting and repair, Watch workflows and the `compare` step, billing, email with the file attached, the version diff view, write steps.

## Capabilities

### New Capabilities

(none — the product contract already exists as the baseline specs; `design.md` lists which baseline requirements this change implements and which it defers)

### Modified Capabilities

- `workflow-schema`: adds cross-end parity — for one schema version, extension and backend validate with the same validator, and the generated JSON Schema artifact agrees with it.
- `workflow-interpreter`: adds a restart-safe queue, waiting runs that do not block the queue, the approved-sites boundary at run time, step time limits enforced outside the page, a cap on restarts, refusal of step types the build cannot execute, and permissions requested at approval and verified at run start.
- `run-scheduling`: adds schedule persistence across restarts and updates, inputs resolved against the scheduled due time, and one-by-one catch-up of missed occurrences (exactly once, including across daylight-saving changes).
- `sign-in-handling`: adds the distinction between a sign-in page and a broken page, and one open sign-in request per site.
- `file-capture`: adds replace-instead-of-duplicate on repeated captures, and failure of downloads that do not finish.
- `device-sync`: adds persistence of accounts, devices, workflows, versions, runs and step logs in PostgreSQL, schedule registration by the device with results matched by occurrence, and monitored email delivery.

## Impact

- New code: the workspace packages and apps above; no code exists yet.
- Backend: new PostgreSQL database (EU region), new HTTPS API, transactional email sender on the product domain.
- Extension: new MV3 extension in the user's normal profile with the permission set from Final Plan section 2.6 (no `debugger`, no `notifications`/`tabs`/`tabGroups`/`webNavigation`), plus an `externally_connectable` entry for the web app's origin.
- CI: typecheck, unit tests, schema parity test and extension end-to-end tests against the fixture portal on every push.
- Depends on the phase 0 gate: target sites, the `debugger` decision and the spike 5 background findings are inputs to this change.
- No changes to Web Page Downloader; its page-saving code is copied in for `save_page`.
