## 1. Preconditions, repository and CI

- [x] 1.1 Record the phase 0 gate outcome in the decision log (gates A to D, spikes 1 and 3, the five target sites, the `debugger` decision, the spike 5 host finding); if the gate has not been held, write down which spike-dependent choices are being assumed (no `debugger`, service-worker host) before building on them
- [x] 1.2 Create the pnpm monorepo with workspaces `packages/workflow-schema`, `packages/interpreter`, `apps/extension`, `apps/backend`, `apps/web`, `fixtures/`, plus `workflows/soak/`; shared TypeScript config and lint
- [x] 1.3 Set up CI: typecheck, lint, unit tests and the schema parity test on every push
- [x] 1.4 Build the fixture portal server: sign-in page with an expiring session, statements list, three download styles (plain link, script-built blob, form post), a control that reacts only to trusted events, a captcha placeholder, and drifted variants of each page
- [x] 1.5 Set up the Playwright harness that loads the unpacked extension in Chromium or Chrome for Testing (branded Chrome ignores `--load-extension`) against the fixture portal, and add it to CI

## 2. Workflow schema package

- [x] 2.1 Define schema version 1 in zod with `jitless` set before any schema is built: schema version, trigger (cron, timezone, late-run window and its unit), inputs, the sixteen step types, effects, locators, expect, `onFail`, `idempotencyKey`, site list; generate the JSON Schema artifact from it
- [x] 2.2 Implement `validateWorkflow()` with named errors: structural rules, then semantic rules (effect on every acting step, locator order, unique step ids, expected result on every page step, `navigate` URLs inside the declared domains, placeholders that name declared inputs, iteration cap on `loop`); reject write steps, `permissions.writes: true` and later-phase step types
- [x] 2.3 Implement typed inputs and `{{name}}` interpolation in URLs, values and `saveAs`, with time-relative defaults such as `previous_month` resolved against a supplied reference time; unit tests
- [x] 2.4 Implement occurrence computation with croner: due times in the workflow's timezone, late-window end, occurrence identity (workflow id plus scheduled due time), exactly one occurrence across DST gaps and overlaps; unit tests
- [x] 2.5 Implement the plain-language renderer (steps, checks, site list as sentences) and a test that every step type renders
- [x] 2.6 Write the parity test: the same valid and invalid documents through the validator as bundled in the extension, as bundled in the backend, and through the generated JSON Schema

## 3. Interpreter package

- [x] 3.1 Define the `PageAdapter` port (open page, dispatch event, read DOM, role and name, wait via observer, download hooks) and the fake adapter for tests
- [x] 3.2 Implement the resumable state machine: state plus next step, saved after every step, event-driven stepping, no timer loops
- [x] 3.3 Implement the run state model: terminal states (`succeeded`, `failed-and-notified`, `expired-missed`, `skipped-duplicate`, `stopped-by-user`), waiting states (`sign-in-requested`, `ask-human`) and the allowed transitions between them
- [x] 3.4 Implement ranked locator resolution with logging of which locator matched and a warning on fallback
- [x] 3.5 Implement the page steps `navigate`, `click`, `type`, `select`, `check`, `extract` and `assert` with expected-result checks (text visible, field equals, element present) and time limits
- [x] 3.6 Implement the non-page steps: `transform` with the bundled functions (format date, parse number, regex, table lookup), `branch`, `loop` with its iteration cap, `output` (local file, email notice) and `ask_human`
- [x] 3.7 Implement `wait_for` through the adapter's observer with a time limit, the `onFail` policies (`request_sign_in`, `ask_human`, `stop`) and the workflow retry policy on read-only steps
- [x] 3.8 Implement the pre-run checks: read-only enforcement naming the offending step, refusal of step types this build cannot execute (`compare`), and the idempotency check against succeeded keys
- [x] 3.9 Enforce the site boundary: refuse a `navigate` whose resolved URL is outside the declared domains; no read or action while the tab is on another domain
- [x] 3.10 Implement step time limits enforced by the host, the restart counter (at most two restarts, then `failed-and-notified`) and the captcha pause
- [x] 3.11 Write engine unit tests with the fake adapter: locator fallback and warning, expected-result failure, `wait_for` timeout, each `onFail` policy, stalled step, third interruption, off-site URL, unsupported step type
- [x] 3.12 Write DOM-side locator tests in jsdom against the fixture HTML, including the drifted variants and open shadow roots

## 4. Extension runner host

- [x] 4.1 Scaffold the WXT MV3 app with React and the Final Plan 2.6 permission set: `storage`, `alarms`, `sidePanel`, `scripting`, `power`, `offscreen`; optional per-site access and optional `downloads`; `externally_connectable` for the web app origin; `background` only if spike 5 supports it; no `debugger`, `notifications`, `tabs`, `tabGroups`, `webNavigation`
- [x] 4.2 Implement the on-device stores in `chrome.storage.local`: workflow store (every version, approval record per version, restore of an earlier version, append-only change log), run queue, active run state, succeeded idempotency keys, result outbox
- [x] 4.3 Implement the approval screen built from the workflow document (steps, checks, sites) and request site access and `downloads` directly in the approve click; a declined request leaves the version unscheduled
- [x] 4.4 Implement the file-import command behind a developer flag: file → validate → approval screen → schedule
- [x] 4.5 Implement the automation window manager: own unfocused window in the normal profile, acts only in tabs it opened, raised only for the recorded window-state fallback
- [x] 4.6 Implement the run queue: one active run, arrival order, persisted across restarts and extension updates; waiting runs give up the slot and resume when the device is free
- [x] 4.7 Implement the real `PageAdapter` on content scripts injected only into approved origins (all frames, open shadow roots)
- [x] 4.8 Implement resume: continue from the saved step when the service worker restarts and the tab is still open; restart from step 1 after a Chrome restart or a closed tab
- [x] 4.9 Implement the per-step watchdog alarm and the pre-run permission check (`permissions.contains`)
- [x] 4.10 Implement the offscreen document: file saver for captured bytes, and the optional runner host behind a build flag with `chrome.*` calls bridged to the service worker
- [x] 4.11 Implement the kill switch: stop the active run as `stopped-by-user`, hold queued and waiting runs, release on user action
- [x] 4.12 Implement the side panel status view (last run per workflow, current run, pending questions, held and queued runs) and the toolbar badge states (idle, running, needs sign-in, needs attention)

## 5. Scheduler

- [x] 5.1 Create alarms from the shared occurrence computation; rebuild them from stored schedules on every service worker start, on `onStartup` and on `onInstalled`
- [x] 5.2 Implement late runs and catch-up: each missed occurrence inside its window runs once, oldest first, with inputs resolved against its due time; occurrences outside the window are recorded as `expired-missed`
- [x] 5.3 Hold `chrome.power` keep-awake during a run and release it afterwards
- [x] 5.4 Enforce the per-site hourly run cap, with excess runs held visibly in the queue
- [x] 5.5 Implement on-demand runs from the side panel under the same checks and reporting
- [x] 5.6 Write scheduler tests with a fake clock: computer off for several days, extension update inside a late window, month boundary, DST change

## 6. Sign-in flow

- [x] 6.1 Implement the session check at run start and sign-in detection (sign-in form present, or tab left the workflow's sites); a missing expected page without a sign-in signal fails with a broken-page report
- [x] 6.2 Implement the sign-in request keyed by site: badge state, side panel entry, email through the backend; later runs and checks for the same site join the open request
- [x] 6.3 Implement the bring-window-forward action: button in the side panel, and the web-app landing page that messages the extension through `externally_connectable`
- [x] 6.4 Implement resume from the paused step when the expected page appears, for every run waiting on that site, and expiry to `expired-missed` at the end of the late-run window
- [x] 6.5 Implement the early check at the start of each due day, with signed-out sites grouped into one list
- [x] 6.6 Add end-to-end tests against the fixture portal: pause → sign in → resume; expiry; error page instead of sign-in page; early check followed by the run produces one request

## 7. Download and save_page steps

- [x] 7.1 Implement the fetch method: page-session fetch of a plain link, bytes captured and passed to the offscreen saver
- [x] 7.2 Implement the blob-catch method for script-built files (main-world hook)
- [x] 7.3 Implement the `chrome.downloads` watch method: metadata only, renamed in `onDeterminingFilename`, completion and interruption tracked
- [x] 7.4 Implement method selection per step (fetch for plain links, otherwise blob catcher and watcher armed together) and record the method that worked in the step log and in the per-site table
- [x] 7.5 Implement saving under `saveAs` in a Downloads subfolder with interpolated names and overwrite on conflict
- [x] 7.6 Implement the MIME and size assertions, naming the failed check; interrupted, cancelled or unfinished downloads fail the step and no partial file is reported
- [x] 7.7 Implement `save_page` as HTML or text, using the page-saving code copied from Web Page Downloader
- [x] 7.8 Add end-to-end tests against the fixture portal: each of the three methods, error page served as a PDF, interrupted download, restarted run leaves one file

## 8. Run observability

- [x] 8.1 Record the per-step run log: status, timing, matched locator, checks passed or failed; no page content
- [x] 8.2 Report every terminal and waiting state to the backend with the occurrence's scheduled due time
- [x] 8.3 Queue results in the outbox while the backend is unreachable and deliver them on reconnect
- [x] 8.4 Send the default run notice (workflow, time, outcome; no content, no attachment) through the backend

## 9. Backend and web app

- [x] 9.1 Scaffold Fastify + Drizzle + PostgreSQL + pg-boss; write the migrations for account, device, workflow, workflow_version, run, step_log and the supporting tables (schedule registration, expected run, email log), all account-scoped
- [x] 9.2 Implement accounts with the chosen auth library: email and password, email verification, password reset, optional TOTP with recovery codes, sessions
- [x] 9.3 Implement device pairing: one-time code shown in the web app, exchanged for a device token; device status list; unpairing withdraws the device's schedules
- [x] 9.4 Implement workflow backup (all versions) and restore; restored versions arrive unapproved on the new device
- [x] 9.5 Implement schedule registration and withdrawal from the device, and expected runs per device computed with the shared occurrence code
- [x] 9.6 Implement run-result ingest: terminal and waiting states with step log, matched to the expected run by workflow and scheduled due time, restricted to the account, no page content
- [x] 9.7 Implement missed-run detection at the late-window end plus a grace period, and the reconciliation job that surfaces expected runs with neither a terminal state nor a sent missed-run notice (made offline-aware by `add-offline-aware-scheduling` task 3.2, which lands before group 10)
- [x] 9.8 Integrate the transactional email provider behind a mailer interface with SPF and DKIM on the product domain; send run notices and failure, sign-in and missed-run emails; log delivery failures with recipient and reason
- [x] 9.9 Implement the retention job that deletes run logs older than 30 days
- [x] 9.10 Build the minimal web app in React: sign-up and sign-in with TOTP enrolment, pairing code, device list, workflow list with last run, run history, sign-in request landing page
- [x] 9.11 Write backend integration tests (pairing, ingest, schedule registration, missed-run detector, reconciliation) and the scheduled self-check that runs the detector against synthetic runs
- [x] 9.12 Deploy to the EU VM with managed Postgres; set up error alerting and database backups; run a restore drill; set the uninstall URL that deregisters a device <!-- 2026-12-09: LIVE at https://bwa.pagepocket.app (Contabo VPS, EU/CET); deviations from the Ubicloud runbook logged in agents.md — Postgres self-hosted in Docker (not managed), alerting stderr-only for now (webhook pending), uninstall URL endpoint live (extension registers it on pairing). Restore drill PASS. -->
- [x] 9.13 Wire the device side of sync (found missing in verification): register schedules and push backup on mutation and pairing, retry failed syncs on the flush cadence with panel-visible errors, and restore from backup into unapproved drafts

## 10. Soak test and gate

Starts after `add-offline-aware-scheduling` groups 1 to 3 and `harden-run-correctness`, so the soak exercises the final semantics. Sites: from the poll if it has named five, otherwise sites the team itself uses (decision-log 008).

- [ ] 10.1 Choose the three real Fetch workflows from the target sites (at least one monthly job run with different months, at least one weekly or daily job) and hand-author their JSON in `workflows/soak/`, including `onFail: request_sign_in` and download checks
- [ ] 10.2 Import, approve on device and schedule all three; verify that idempotency keys prevent duplicate fetches
- [ ] 10.3 Run the two-week soak with the no-silent-failure audit: every scheduled occurrence has a backend-confirmed terminal state, or a waiting state while its late-run window is still open <!-- the audit prints from `pnpm --filter @bwa/backend soak-report --since <day>` (add-soak-evidence-report): the audit section lists every expected run with its verdict, the silent failures by workflow and due time, and the pass line; run it weekly and attach the output (owner-tasks §5) -->
- [ ] 10.4 Run the disruptive drills: kill the service worker mid-run, close Chrome overnight, sleep through a due time, cover the automation window, close the automation window mid-run, revoke site access, take the backend offline for a day, change a fixture page's DOM and verify the failure path; work by hand in the same portal in the user's own tab while a run is active (the run must not touch that tab, and the user must not be disturbed); sign out of a portal by hand between runs (the next run raises one sign-in request); run one soak computer with the extension in a dedicated Chrome profile and record which sites end the user's own session when the automation signs in (single-session sites); turn the computer off over a long weekend (every expected run that outlives its window sits as awaiting the device, since the device made no heartbeat contact after the due time — no missed-run email may arrive; if the absence passes the offline threshold with runs waiting, the one offline-period email arrives, once per period; on return the away summary lists exactly what happened, and the `latest` workflow has fetched its newest missed occurrence once, older in-window ones `skipped-superseded`, not once per missed day); open Chrome and close it again inside a late-run window (exactly one missed-run email: the device made contact inside the window but produced no result); on the fixture portal's statements page, a target pointing at the per-row Download link WITHOUT `within` fails with an ambiguity report and WITH the row scope downloads the right month (harden-run-correctness 2.1–2.3); approve a workflow scheduled on another paired device and verify the schedule moves and the old device disables its local schedule with a notice at its next contact (harden-run-correctness 5.x); delete a running Chrome's schedule alarm (`workflow:<id>`) while Chrome keeps running and verify the next contact names that schedule in `missing`, the backend surfaces a `missing-schedule-alarm` alert at once (well inside the 15-minute contact cadence), and the device re-arms the alarm from storage; delete a running Chrome's step watchdog alarm and verify the host re-arms it or the run fails loudly instead of hanging (harden-run-correctness follow-up; schedule-alarm expectations per fix-offline-and-recorder-review 5.1) <!-- drills added by harden-run-correctness task 7.2 -->
- [ ] 10.5 Triage and fix every soak finding; log locator warnings; update the per-site download-method table and the session-lifetime table; measure the heartbeat's cost while Chrome idles (15- vs 30-minute interval) and how often the offline-period email fires over the two weeks (the two measurements decision 007's revisit trigger waits for) <!-- all four numbers print from the same command: `pnpm --filter @bwa/backend soak-report --since <day>` renders the download-methods-per-site table, the session-lifetime table (median/longest spans, open spans), the per-device contacts-per-day against the 15-minute cadence (median 96 ≈ 15 min, 48 ≈ 30 min) and the offline-period emails sent — copy the section into the findings, don't recompute by hand (add-soak-evidence-report; definitions pinned in apps/backend/src/soak) -->
- [ ] 10.6 Write this change's part of the phase 1 gate report: soak results, state reconciliation, session-lifetime data, known limitations, and what the recorder and store changes need from the findings <!-- attach the soak-report Markdown (and CSV for the ledger) as the evidence: `docs/pilot/soak-report-template.md` mirrors its shape; the audit pass line and the session-lifetime table are the gate's soak lines (add-soak-evidence-report) -->

## Archive note (spec sync state, 2026-12-09)

`add-offline-aware-scheduling` archived first with its specs synced manually (it MODIFIES this change's run-scheduling requirement, which could not wait for the soak). Consequences for THIS change's archive:

- **run-scheduling delta: already fully synced.** All three ADDED requirements are in `openspec/specs/run-scheduling/spec.md`; "Missed occurrences are caught up one by one" is there in the FINAL (catch-up policy) wording from `add-offline-aware-scheduling`, not this delta's original. Skip this delta at archive (archive with `--skip-specs` and apply only the list below, or delete the run-scheduling delta folder first).
- **Still to sync at archive time** (all pure ADDED, none conflict with anything synced since): device-sync (3 requirements), file-capture (2), sign-in-handling (2), workflow-interpreter (7), workflow-schema (1 — "Schema validation is identical on both ends").
