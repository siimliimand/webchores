## 1. Repository and CI

- [ ] 1.1 Create the pnpm monorepo with workspaces: `packages/workflow-schema`, `packages/interpreter`, `apps/extension`, `apps/backend`, `fixtures/`; shared TypeScript config
- [ ] 1.2 Set up CI: typecheck, unit tests and schema parity test on every push; add lint for shared packages
- [ ] 1.3 Add the decision log file and the fixture test-server scaffold under `fixtures/`

## 2. Workflow schema package

- [ ] 2.1 Define the workflow JSON Schema (schema version, trigger, inputs, steps, effects, locators, expect, onFail, idempotencyKey, site list) with zod as the single source and a generated JSON Schema artifact
- [ ] 2.2 Implement validation helpers for both ends (accept/reject with named errors) and reject write steps and unknown step types in schema 1
- [ ] 2.3 Implement the plain-language renderer: steps, checks and site list as sentences, used by the side panel and the approval screen
- [ ] 2.4 Write the parity test: valid and invalid documents produce the same accept/reject decision through extension and backend validators
- [ ] 2.5 Add unit tests for input interpolation (placeholders in URLs, `saveAs`, values)

## 3. Interpreter package

- [ ] 3.1 Define the `PageAdapter` port (open page, dispatch event, read DOM/role/name, wait via observer, download hooks) and the fake adapter for tests
- [ ] 3.2 Implement the resumable state machine: state + next step, saved after every step, event-driven stepping
- [ ] 3.3 Implement ranked locator resolution with logging of which locator matched and warnings on fallback
- [ ] 3.4 Implement expected-result checks (text visible, field equals, element present) with time limits
- [ ] 3.5 Implement `wait_for` via the adapter's observer with a time limit, and `onFail` policies (`request_sign_in`, `ask_human`, `stop`) with one retry on read-only steps
- [ ] 3.6 Enforce read-only: refuse workflows with write steps or `permissions.writes: true`, naming the offending step
- [ ] 3.7 Implement captcha pause and ask-human pause
- [ ] 3.8 Write fixture unit tests: locator fallback + warning, expected-result failure, `wait_for` timeout, restart-from-first-step
- [ ] 3.9 Implement the idempotency check against completed runs before a run starts

## 4. Extension runner host

- [ ] 4.1 Scaffold the WXT MV3 app with the Final Plan 2.6 permission set (storage, alarms, sidePanel, scripting, power, offscreen; per-site access; optional `downloads`; no `debugger`, `notifications`, `tabs`, `tabGroups`, `webNavigation`)
- [ ] 4.2 Implement the automation window manager: own window in the normal profile, never raised except the recorded window-state fallback
- [ ] 4.3 Implement the run queue: one run at a time, queued runs persisted in `chrome.storage.local`, surviving restarts and extension updates
- [ ] 4.4 Implement the real `PageAdapter` on top of content scripts (all frames, shadow-DOM walk)
- [ ] 4.5 Implement run state save/resume on service worker death and Chrome restart (resume check against the page; read-only runs restart from step 1)
- [ ] 4.6 Put the offscreen host behind a build flag, sharing the same adapter contract
- [ ] 4.7 Implement the kill switch: halt active run, hold queue, record explicit states
- [ ] 4.8 Implement the side panel status view (last run, current run, pending questions) and toolbar badge states (idle, running, needs sign-in, needs attention)
- [ ] 4.9 Implement the dev-only import command that loads a hand-authored workflow JSON through validate → approve → schedule

## 5. Scheduler

- [ ] 5.1 Parse cron triggers with croner, honoring timezone and DST
- [ ] 5.2 Implement due-time alarms with late-run windows; catch-up runs on Chrome start inside the window; record expired occurrences
- [ ] 5.3 Recreate alarms from stored schedules on Chrome start and after extension update
- [ ] 5.4 Hold `chrome.power` keep-awake during runs and release afterwards
- [ ] 5.5 Enforce the per-site hourly run cap with excess runs held in queue
- [ ] 5.6 Implement on-demand runs from the side panel under the same checks and reporting

## 6. Sign-in flow

- [ ] 6.1 Implement session check at run start: open site, verify expected page, else pause-and-save into a sign-in request
- [ ] 6.2 Implement the sign-in request: badge state, email via backend, bring-window-forward action, side panel entry
- [ ] 6.3 Implement resume when the expected page appears, and expiry to missed at the end of the late-run window
- [ ] 6.4 Implement the early check on the first due day, with grouped sites in one list
- [ ] 6.5 Add integration tests against a fixture site with a sign-in page (pause → resume → expiry)

## 7. Download and save_page steps

- [ ] 7.1 Implement the fetch method: page-session fetch of the link, bytes captured
- [ ] 7.2 Implement the blob-catch method for script-built files
- [ ] 7.3 Implement the `chrome.downloads` watch method (optional permission prompt on first use) and record which method applied in the step log
- [ ] 7.4 Implement `saveAs` into a named Downloads subfolder with interpolated names
- [ ] 7.5 Implement MIME/size assertions with failures that stop the run and name the failed check
- [ ] 7.6 Implement `save_page` as HTML/text reusing the Web Page Downloader saving code
- [ ] 7.7 Add fixture tests: plain-link download, error-page-as-PDF rejection, watch-method metadata path

## 8. Run observability

- [ ] 8.1 Record the per-step run log: status, timing, matched locator, checks passed/failed; no page content
- [ ] 8.2 Implement explicit terminal states (succeeded, failed-and-notified, sign-in-requested, ask-human, expired-missed) for every run
- [ ] 8.3 Queue results on the device when the backend is unreachable and deliver on reconnect
- [ ] 8.4 Send the default email notice (workflow, time, outcome; no content, no attachment) through the backend

## 9. Backend

- [ ] 9.1 Scaffold Fastify + Drizzle + PostgreSQL; define the migrations for account, device, workflow, workflow_version, run, step_log, all account-scoped
- [ ] 9.2 Implement accounts: email + password, TOTP two-factor, sessions
- [ ] 9.3 Implement device pairing with a one-time code and the device status list
- [ ] 9.4 Implement workflow backup (versions, test cases) and restore endpoints; server copy is backup only
- [ ] 9.5 Implement run-result ingest (status + step log, no page content) restricted to the account
- [ ] 9.6 Implement the expected-run schedule, missed-run detection at late-window end, and the reconciliation job that surfaces runs with neither result nor expiry
- [ ] 9.7 Integrate the transactional email provider behind a mailer interface with SPF/DKIM on the product domain; log delivery failures with recipient and reason
- [ ] 9.8 Deploy to the EU VM with managed Postgres; run a restore drill; verify run history appears in the minimal web app (sign-in, devices, workflows, run history)

## 10. Soak test and gate

- [ ] 10.1 Choose the three real Fetch workflows (from demand-test poll sites) and hand-author their JSON, including `onFail: request_sign_in` and download checks
- [ ] 10.2 Import, approve on device and schedule all three; verify idempotency keys prevent duplicate fetches
- [ ] 10.3 Run the two-week soak with the no-silent-failure audit: every scheduled run must have a backend-confirmed terminal state
- [ ] 10.4 Run the disruptive drills: kill service worker mid-run, close Chrome overnight, sleep through a due time, cover the automation window, mutate a fixture DOM and verify the failure path
- [ ] 10.5 Triage and fix every soak finding; log repairs and locator warnings; update the per-site download-method table
- [ ] 10.6 Write the phase 1 gate report: soak results, terminal-state reconciliation, known limitations; confirm the next change (recorder + store thin build)
