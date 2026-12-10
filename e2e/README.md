# End-to-end tests

Playwright harness that loads an unpacked MV3 extension into Chromium and runs
it against the fixture portal. This is the "packaged extension against the
fixture portal" test layer from the design (decision 2) — the layer that
proves the interpreter's rules hold in a real Chrome, not just in jsdom.

The suite covers all three layers that live here: the harness itself
(mini extension), the fixture portal, and **the real extension runner**
(`tests/extension-runner*.spec.ts`) — import → approve → run on demand, the
kill switch hold, and the queue surviving a Chrome restart — plus the
sign-in flow (`tests/extension-signin.spec.ts`): pause → one request →
resume, expiry, the broken-page rule and the early check (task group 6.6),
the download step (`tests/extension-downloads.spec.ts`): each of the
three methods end to end, the MIME assertion failure on the fixture's
`broken.pdf`, the interrupted download, and the overwrite-on-conflict
restart (task 7.8), and the save_page step
(`tests/extension-savepage.spec.ts`): the html and text page snapshots end
to end plus the mime/minBytes assertion failures (task 7.7), and the
first-run guide (`tests/extension-onboarding.spec.ts`, task 3.2 of
add-onboarding): fresh profile → the guide walks → the first-site grant →
record → a scheduled import's expectation lines and the once-per-workflow
single-session note — the one spec on the unseeded `runnerExtensionFresh`
fixture (see "How the harness works").

## Run

```sh
pnpm e2e                        # from the repo root: builds the e2e extension, then runs everything
pnpm --filter @bwa/e2e test     # same suite, scoped to this workspace (no extension build)
pnpm --filter @bwa/e2e typecheck
```

`pnpm e2e` runs `pnpm e2e:build-ext` first (the `E2E_AUTO_GRANT` extension
build, see below), because the runner specs load the real extension build.
First run needs the browser binary (CI does this in the `e2e` job):

```sh
pnpm --filter @bwa/e2e exec playwright install --with-deps chromium
```

## How the harness works

`support/harness.ts`:

- **`launchWithExtension(extensionPath, {userDataDir})`** launches a persistent
  context with `--load-extension=<path>` and
  `--disable-extensions-except=<path>`. A persistent context is mandatory —
  extensions do not load in a normal browser context. Pass a fixed
  `userDataDir` to launch the SAME profile twice (the restart spec reads the
  first launch's chrome.storage in the second launch's worker). Every test
  gets its own fresh context and portal (see `support/fixtures.ts`).
- **`getBackground(context)`** returns the extension's MV3 background service
  worker: it takes `context.serviceWorkers()` (which only ever contains
  service workers) filtered to `chrome-extension://` URLs and otherwise waits
  for the `serviceworker` event. The extension id is discovered from the
  worker URL's host — no hardcoded id, they are random per load.
- **`startPortal()`** imports `createApp()` from the `fixtures` workspace
  package (exposed as TS source through its `exports` map) and serves it on
  an ephemeral `127.0.0.1` port. Each test boots and closes its own instance.
- **`portalUrl(portal)`** — the same portal under `portal.e2e.test`
  (see "The portal hostname" below).

Four extension fixtures (`support/fixtures.ts`):

- `extension` — env-aware (`E2E_EXTENSION_PATH`, resolved relative to the
  repo root); the portal specs use it and only need *a* browser.
- `miniExtension` — pinned to `support/mini-extension/` so the harness specs
  keep testing the harness even when CI exports `E2E_EXTENSION_PATH`.
- `runnerExtension` — the real apps/extension build (default
  `apps/extension/.output/chrome-mv3-e2e`, same env override). Seeds
  `onboardingSeenAt` (the `{ seenAt: <ISO> }` marker of
  `apps/extension/src/onboarding/state.ts`) through the freshly launched
  service worker BEFORE the test body: the first-run guide auto-opens as a
  full screen while the marker is absent, and every pre-onboarding spec
  opens `sidepanel.html` expecting the status view — the seed makes each of
  them an honest already-onboarded device (they test non-first-run
  behaviour, which is what they always pinned).
- `runnerExtensionFresh` — the SAME launch (same flags, same auto-grant
  build) with only the seed skipped, so the onboarding spec
  (`tests/extension-onboarding.spec.ts`) sees the real first run (the guide
  auto-open). Nothing else differs.

## The extension under test: two build variants

| Command | Output | Used by |
| --- | --- | --- |
| `pnpm --filter @bwa/extension build` | `.output/chrome-mv3` | CI `unit` job (manifest guard), production |
| `pnpm e2e:build-ext` (= `E2E_AUTO_GRANT=1 pnpm --filter @bwa/extension build`) | `.output/chrome-mv3-e2e` | the runner specs, CI `e2e` job |

The variants write separate directories (wxt.config.ts's `outDirTemplate`),
so building the e2e variant never replaces the production build a real
browser has loaded. `E2E_EXTENSION_PATH=<dir>` (absolute or
repo-root-relative) overrides where the runner specs load the extension
from; CI exports `E2E_EXTENSION_PATH=apps/extension/.output/chrome-mv3-e2e`
after the build step.

### The auto-grant variant (`E2E_AUTO_GRANT`), and why it exists

Headless Chromium cannot render extension permission prompts: the side
panel's `browser.permissions.request` in the approve click (decision 8)
cannot be answered, and without a real grant nothing runs. The e2e build
compiles the `E2E_AUTO_GRANT` constant (vite define, set from
`process.env.E2E_AUTO_GRANT === '1'`, **default off**) to `true`, which
changes exactly these seams:

1. **Approve click** (`ApprovalScreen.tsx`): the permission request resolves
   `true` immediately. Everything after it is the REAL flow: the approval is
   recorded (with the requested origins), the version is activated and
   scheduled, the in-page script registration happens.
2. **Pre-run permission gate** (`background.ts`'s `permissions.contains`
   dep): consults the union of the RECORDED approval records (what the user
   approved) before falling back to the real API — approved workflows run
   without real grants, unapproved ones still fail the gate.

Both permission seams live in ONE module — `src/lib/e2eGrant.ts`. The same
define also gates the `__bwa_test` alarm-handler surface in
`background.ts` (see below), so the define is referenced from exactly two
files.

The default build compiles the constant to `false` and the bundler
dead-code-eliminates every guarded branch: grep the built JS for the
`[bwa/e2e]` and `__bwa_test` markers — **0 hits** in the production build,
present in the e2e build. The
production manifest also has NO `host_permissions`; the e2e build adds
`*://*.portal.e2e.test/*` (see below), which is a manifest diff, not a
permission-list change — the manifest guard passes on both variants.

Another variant diff, added by the deploy wave (task 9.12):
`externally_connectable.matches` carries the dev origins on BOTH builds plus
the PRODUCTION web origin (`https://backend.example.invalid/*` by default,
override with `PROD_WEB_ORIGIN` at build time) on the DEFAULT build only —
the e2e variant keeps exactly the dev origins (nothing in this suite talks
to a production origin). Same rule as above: a manifest KEY, not a
permission; `src/manifest.test.ts` pins each variant's origin list.

### The `__bwa_test` test surface (e2e build only, same define)

Time-dependent alarm handlers cannot fire on schedule inside a test: the
early check is 08:00 in the trigger's timezone, and a sign-in late-run
window is hours long. Under the SAME `E2E_AUTO_GRANT` define, the e2e
build's `background.ts` installs the alarm dispatcher's handlers on the
service worker global:

```ts
globalThis.__bwa_test = {
  handleSignInExpiry(runId),      // what a fired signin-expire:<runId> runs
  handleEarlyCheck(workflowId),   // what a fired early-check:<id> runs
  sendGroupedEarlyCheckEmail(),   // what the signin-group-email alarm runs
}
```

These are the REAL host/scheduler functions the `onAlarm` listener routes
to, over the real stores — the surface only replaces the clock. It is
re-installed on every service-worker revival (the background module re-runs).
The default build compiles the constant to `false` and eliminates the branch:
grep the built JS for `__bwa_test` — **0 hits** in the production build,
present in the e2e build. The specs reach it through
`callTestSurface()` in `support/runner.ts`. No new defines were added.

### Service-worker logs (`E2E_SW_LOGS=1`)

Headless runs have no devtools window, so extension-side `console.*` output
is invisible by default. Launching with `E2E_SW_LOGS=1` makes
`support/harness.ts` forward every extension service worker's console
messages to the test process's stdout, prefixed
`[sw] ` — the MV3 worker is discarded and revived mid-suite, so the hook
attaches to every `serviceworker` event, not just the initial one:

```sh
E2E_SW_LOGS=1 pnpm --filter @bwa/e2e test tests/extension-signin.spec.ts
```

### The portal hostname (`portal.e2e.test`)

Workflow documents declare `permissions.domains` and the validator's
hostname rule rejects IP literals (`127.0.0.1` fails zod — the last label
must start with a letter). So the e2e workflows declare the domain
`portal.e2e.test`, and the harness maps it to 127.0.0.1 **inside the test
browser only** via `--host-resolver-rules=MAP portal.e2e.test 127.0.0.1`.
No `/etc/hosts` entry, no network — ports do not affect Chrome match
patterns, so `*://*.portal.e2e.test/*` covers the ephemeral portal port.
Chrome accepts the dynamically registered in-page script for this origin
because the e2e build's manifest grants it at load time (headless cannot
grant at runtime, and Chrome silently does not inject into ungranted
origins even when their registration succeeded).

## The download specs: what they pin

`tests/extension-downloads.spec.ts` — the task-7.8 scenarios, against the
fixture portal and the REAL hooks (the e2e build's manifest grants
`downloads` at install time — see below — so the real `chrome.downloads` API
exists; the auto-grant shim only answers `permissions.contains`).

Every workflow document is built in-test against schema v1, validated with
the one validator, imported through the real dev-flag-gated handler and
approved through the real `approve-version` handler. The tests pre-authenticate
the browser profile against their own portal instance (`signInPortal` — the
automation tab shares the profile, so the run's session cookie rides along);
the documents therefore start directly at the download page. Files are
asserted through `chrome.downloads.search` IN THE SERVICE WORKER — never the
filesystem (the baseline's "no disk reads", mirrored test-side: the tests
read exactly what the runner reports).

- **Plain link → fetch** — the file lands at
  `BrowserWorkflowAutomation/statement-2026-01.pdf`, complete; the step log
  names `download method: fetch`; the per-site method table
  (`chrome.storage.local` key `downloadMethods`, keyed
  `${siteKey}|${primary locator}`) records `fetch`.
- **Script-built blob → blob-catch wins** — the MAIN-world catcher's capture
  arrives and claims the race before Chrome's own download completes; the
  page's Chrome-side copy is cancelled and erased, so exactly ONE completed
  entry exists at `BrowserWorkflowAutomation/export.csv`; the table records
  `blob-catch`.
- **Form post → watch** — the method is `watch`, the run succeeds, exactly
  one completed download. (See "the download-behaviour split" below for what
  this spec can and cannot assert about the rename in this headless build;
  the rename itself is pinned by the hooks unit tests — the determining
  handler suggests the `BrowserWorkflowAutomation/<name>` path — and the
  blob spec exercises real Chrome naming end to end.)
- **broken.pdf** — the server's content type lies (`application/pdf` over an
  HTML body); the content-level check on the CAPTURED bytes fails the `mime`
  check, the run ends `failed-and-notified` with `EXPECT_MISMATCH` naming
  `mime`, and the step log shows the failed check result.
- **Interrupted download** — the fixture route streams 64 KiB of a promised
  1 MiB and destroys the socket 100 ms in; the step fails with
  `interrupted` in the report and `downloads.search` shows NO download at
  the target name (the partial was cleaned up best-effort).
- **Restarted run leaves one file** — the same document (no idempotencyKey,
  so no skip) runs twice; `downloads.search` keeps one history entry per run
  but both point at the SAME overwritten path — one distinct file, no
  `(1)` uniquify suffix.

The download routes (`/files/*`, the blob and form pages) need the portal
session, so the fixtures' statements page carries an "Integrity check files"
section linking `/files/broken.pdf` and `/files/interrupted.bin` — giving
the download-validation targets reachable step targets (see
fixtures/README.md). The interrupted route itself was added for this suite.

## The save_page specs: what they pin

`tests/extension-savepage.spec.ts` — the task-7.7 scenarios, against the
fixture portal and the REAL capture path (the serializer runs in the run
tab's top frame in the ISOLATED world; the bytes are delivered through the
same offscreen blob bridge + `chrome.downloads` pipeline as the download
hooks, `conflictAction: overwrite`).

Every document follows the download specs' shape (pre-authenticated profile,
straight to `/statements`, no idempotencyKey, import → approve → run on
demand, terminal state polled from `runHistory`). Files are asserted through
`chrome.downloads.search` IN THE SERVICE WORKER — never the filesystem.
Blob-URL downloads report no `mimeType` in `downloads.search`, so the mime
verdict lives in the step log's check results (the extension's own
adapter-reported type) and `downloads.search` pins the NAME, the completion
and the byte size.

- **html kind** — the styled snapshot lands complete at
  `BrowserWorkflowAutomation/statement-page.html`; the step log names the
  save (`page saved: statement-page.html`) and records the passing `mime`
  check (`text/html`); `totalBytes` clears the declared `minBytes: 200`.
- **text kind** — the plain-text snapshot lands at
  `BrowserWorkflowAutomation/statement-page.txt`, `mime` (`text/plain`)
  passes.
- **mime mismatch** — the step declares `application/pdf` for an html
  snapshot; the run ends `failed-and-notified` with `EXPECT_MISMATCH` naming
  `mime`, the step log shows the failed check, and the run never reports
  success (the snapshot was saved BEFORE the check — the log names the save
  either way).
- **minBytes mismatch** — the cheapest honest tiny-body fixture: NO new
  portal route. The ordinary statements page serializes to a few KB, so an
  absurdly high `minBytes: 10_000_000` exercises the size-check failure path
  on a REAL snapshot; the failure names `minBytes` with the expected value.

### The e2e `downloads` permission

The auto-grant shim answers `permissions.contains` from the recorded
approvals, but the `chrome.downloads` API NAMESPACE only exists once the
permission is really granted — headless cannot prompt. The e2e build
therefore adds `downloads` to the manifest's REQUIRED permissions at build
time (`E2E_AUTO_GRANT`, same seam as the `portal.e2e.test` host permission);
the production build keeps `downloads` OPTIONAL ONLY, pinned by
`src/manifest.test.ts` on the default build. The approval-record path is
asserted by every download spec: the recorded approval MUST list
`requestedOptionalPermissions: ['downloads']` (computeApprovalRequest →
recordApproval), so a seam that ever drops optional permissions fails
loudly in the test instead of silently at run time.

### The download-behaviour split (empirically pinned)

Playwright hijacks every download in a context
(`Browser.setDownloadBehavior` → GUID-named files in its artifacts dir),
which overrides both the extension's `downloads.download` filenames and the
watch rename — the exact surfaces the download specs assert. Three
behaviours were probed in this harness (new headless, chromium channel):

| behaviour | downloads complete? | final names |
| --- | --- | --- |
| Playwright's own (`allowAndName`) | yes | GUIDs (everything masked) |
| CDP `default` | blob: and `downloads.download` yes; **navigation-initiated network downloads hang forever** | real names |
| CDP `allow` + `downloadPath` | navigation-initiated network downloads hang too | GUIDs |

`support/harness.ts` therefore exports `restoreRealDownloadBehavior`
(CDP `default`): the fetch, blob, broken, interrupted and overwrite specs
call it (real names, real `downloads.download` flow, the page's blob
download completes and the winner's cleanup is observable), while the watch
spec stays on Playwright's behaviour — the form post is a
navigation-initiated network download, which never completes under the
override. Under it the run still succeeds via `watch` and the method table
records it; only the on-disk NAME is masked. If a future Playwright or
Chromium fixes navigation downloads under `default`, the watch spec can call
the helper and re-gain its renamed-path assertion (the TODO is marked
inline).

## The runner specs: what they pin

`tests/extension-runner.spec.ts` and `tests/extension-runner-hold.spec.ts`:

- **App shell** — SW alive, side panel renders (badge strip idle, empty
  workflow list, "connected" indicator), file import enabled unflagged
  (add-store-thin-build task 1.3) with the "Save the sample workflow file"
  affordance present.
- **Golden path** — file import (no flag) → approval screen (the
  `renderWorkflow` sentences, sites line, NO downloads line) → approve (the
  auto-grant resolves; approval recorded, version activated + scheduled) →
  run now → the run reaches `succeeded`: automation tab on the portal sign-in
  page (not the user's tabs), the run log names the matched locator,
  outbox entry, empty queue, badge back to idle. A second run of the same
  workflow is skipped as `skipped-duplicate` (constant idempotency key), no
  new tab. (Delta specs: on-device approval; idempotency.)
- **Kill switch** — workflow A (sign-in page, then a never-true
  `wait_for`) runs, workflow B (captcha page) queues behind it → engage the
  hold via the panel → A ends `stopped-by-user`, badge "Runs are on hold",
  B stays queued → release → B starts and reaches its recorded end state.
- **Queue survives restart** — hold engaged BEFORE run-now: the entry is
  queued, never started; the whole context is closed and relaunched with the
  same `userDataDir`; the new worker's storage still has the entry; release
  through the new panel → the run completes. (Delta spec: "Queued run
  survives Chrome restart".)

Two documented deviations from the original sketch:

- The kill-switch spec's workflow B navigates to `/captcha`, where the
  interpreter's captcha probe ALWAYS matches (the fixture page has
  `id="captcha-checkbox"`). A captcha pause is a *waiting* state
  (`ask-human`), not a terminal one — "never solve a captcha" is the rule —
  so the spec pins B pausing as `ask-human` after release (and thereby pins
  the captcha probe e2e).
- The `run-on-demand` reply arrives only after the FIRST step executed (the
  background handler awaits `maybeStartNext` → `startRun`), so the panel's
  "Run queued." notice can lag the queue by a step — the specs poll storage
  for the run state instead of relying on the notice.

## The sign-in specs: what they pin

`tests/extension-signin.spec.ts` — the group-6.6 scenarios. The workflow
documents are the sign-in under-test shape (`signInWorkflowDoc` in
`support/runner.ts`): navigate to `/statements` expecting the statements
table ("Month"), `onFail: 'request_sign_in'` on that step — the
golden-path document's `onFail: 'stop'` is untouched. A signed-out portal
redirects to `/signin` (password field = the sign-in signal), so the run
pauses `sign-in-requested`.

**Portal state isolation:** every test boots its OWN portal instance
(`support/fixtures.ts` — `startPortal()` per test) whose in-memory sessions
start empty, so every run lands signed-out unless the TEST itself signs in
(through the run's kept automation tab, `demo`/`hunter2`). `POST /signout`
is never needed: there is no prior session to destroy, and one test's
sign-in can never leak into another's portal or browser profile.

- **Pause → sign in → resume** — the run waits, exactly ONE
  `sign-in-email` outbox entry, the request names the run, badge
  needs-sign-in; the user signs in on the kept tab; that page-ready load is
  the observation that resolves the request and resumes the run from the
  paused step → `succeeded`, request resolved, badge idle, queue empty.
  Delta ("two workflows on one portal"): B runs behind A and JOINS the open
  request (still one request, one email); one sign-in resumes A, and only
  after A's slot frees does B resume — pinned by history order plus a
  sampling guard that B is never the active run while A holds the slot.
- **Expiry** — the waiting run arms `signin-expire:<runId>` at due +
  `lateRunHours` (the spec reads the due instant from `startedAtDueRef` and
  asserts the alarm's `scheduledTime`); firing it through `__bwa_test` ends
  the run `expired-missed` (history + outbox, occurrence-free matching the
  on-demand identity), CLOSES the automation tab, empties `waitingRuns`,
  closes the run-sourced request and returns the badge to idle.
- **Broken page, not a sign-in page** — a 404 target (the fixture's unknown
  paths serve plain "Not found", no form) with `request_sign_in` ends
  `failed-and-notified` with `BROKEN_PAGE`; no request in `signInRequests`,
  no `sign-in-email` entry, badge idle.
- **Early check → run joins** — `handleEarlyCheck` probes through the
  throwaway probe tab and raises ONE `early-check`-sourced request (the tab
  is closed again; `sendGroupedEarlyCheckEmail()` produces exactly ONE
  grouped entry listing the site); a run started while still signed out
  JOINS it (no second email, original source kept); one sign-in resumes it
  to `succeeded`.

### Sign-in spec deviations and notes

- **A group-6 defect, found by these specs and fixed minimally**
  (`src/adapter/chromeAdapter.ts`, the `alarms.onCreated` handler): a run
  that pauses `sign-in-requested` at its FIRST step never arms a step
  watchdog (waiting settles arm nothing) — and since fix-offline-and-
  recorder-review task 4.2, an on-demand run arms no expiry alarm either
  (no occurrence, no window) — so the pending first-navigate tab
  registration had NO settle trigger left: the automation tab never reached
  the run-tab registry, and the task-6.4 page-ready observation (which maps
  tabs to runs THROUGH that registry) could never resolve the sign-in. The
  fix settles the pending registration directly: the host's WAIT
  finalization adopts it through the adapter's `settleRunTab` surface
  (`deps.settleRunTab`, wired in the background). Every resume-based spec
  above hangs without it.
- **The expiry spec runs a SCHEDULED occurrence with the early check opted
  out** (`lateRunHours: 6` on the trigger + `earlyCheck: false`): an expiry
  needs an occurrence, and an on-demand run has none — by design
  (fix-offline-and-recorder-review task 4.2) it never expires. The cron
  targets the next UTC minute (~65s out), so the REAL workflow alarm fires
  mid-test and the expected `when` (occurrence due + the window) is
  computable from the waiting run's occurrence. The REAL alarm fires about a
  minute after the due time, so the catch-up honestly records the run as
  "ran late" — the spec pins the away-summary dot and clears it through the
  panel's mark-seen message (design decision 5) instead of expecting an
  idle badge. The scheduled-occurrence variant was once impossible at every
  test hour — scheduling armed the
  morning early check, in the PAST whenever the test ran after 08:00 in the
  trigger's timezone, whose probe raises an early-check request that STAYS
  OPEN by design (so the badge can never return idle); the task-4.2
  `earlyCheck: false` opt-out removes exactly that (no check alarm is ever
  armed, and a worker restart re-runs no check for it).
- **"A run resumed then left waiting again re-arms its expiry"** is not
  re-pinned e2e (it needs a second still-signed-out cycle after a resume);
  the unit suite covers the re-arm, and the wave's `resumedOnce` guard
  (no second email on the re-wait) is implicitly pinned by the one-email
  assertions above.
- **The early-check probe tab is pinned indirectly**: it lives for well
  under a second, so the spec asserts the OUTCOME — the `early-check`
  request exists (only the probe can raise it) and no portal page remains
  after `handleEarlyCheck` returns (the tab was closed).
- The early-check request's daily guard (`lastGroupedEmailDate`) is what
  makes the spec quiet even though `handleEarlyCheck` also arms the real
  60-second debounce alarm: by the time it fires, the request is already
  marked emailed-today, so the grouped email fires once.

## The drafting spec (route B, own key): what it pins

`tests/extension-drafting.spec.ts` — add-own-ai-drafting task 5.3, against
the fixture portal and a SCRIPTED FAKE provider (`support/fakeAnthropic.ts`):
record → the review screen's "Draft with AI…" → the first-draft disclosure →
the standing answers + notes + key settings (a TESTED model) → Start → a
scripted first draft that validates but fails EXACTLY ONE self-test check
(the entry page path; an extra `ai-landing` navigate keeps every other step
on the recorded page) → the "Testing the draft on your recording…" beat and
the named failure report → the masked report flows back to the provider (the
fake server asserts the second request's newest user turn names the failing
step id + `Failed check: page.`) → the revised draft passes → the approval
screen for version 2, whose readiness gate shows the injected standing
answers and the passing replay. The wire assertions capture every request
body: exactly two sends, the recorded month's RAW value (`2026-03`) appears
in NONE of them while its `{{v1}}` placeholder does, and turn 1 carries the
masked recording, the notes and the standing answers — plus the provider
contract itself (`x-api-key`, `anthropic-version`, the direct-browser-access
opt-in, the model id).

The fake provider is reached at its REAL origin without the real network:

- `launchWithFakeAnthropic` mirrors the harness launch and adds two flags:
  `--host-resolver-rules=MAP portal.e2e.test 127.0.0.1,MAP api.anthropic.com
  127.0.0.1:<port>` (the provider URL is hardcoded, so the mapping carries
  the ephemeral port — Chromium's MAP replacement supports host:port) and
  `--ignore-certificate-errors` for the fake's committed throwaway
  self-signed certificate (test material, embedded in the support file).
- The e2e build's manifest grants `https://api.anthropic.com/*` at install
  (the wxt.config.ts `E2E_AUTO_GRANT` block, the same seam as `downloads`):
  headless cannot answer the key form's `permissions.request` prompt, and
  the grant makes the whole real key flow (panel request → background
  contains check → the provider fetch, CORS-exempt under a host permission)
  take its granted path. No provider seam exists in the extension — the
  request shape, the turn loop and the key flow are the real code.

One observability wrinkle the spec documents: a route-B conversation runs
inside ONE awaited `drafting-start` message, so the STARTING panel cannot
refresh mid-flight. The spec observes the persisted session through the real
`drafting-get-state` protocol, then opens a SECOND side-panel tab (what
reopening the panel does) and walks back into the live drafting screen —
that view mounts on the persisted state and its own 2 s poll renders every
beat (self-testing → failure report → the approval hand-off).

## The side panel as a tab

The panel is tested as a TAB: `context.newPage()` +
`chrome-extension://<id>/sidepanel.html`. Everything extension-internal is
read through that page (`chrome.storage` and `chrome.runtime.sendMessage`
exist in every extension page), so storage and protocol access never depend
on the background service worker being awake — a captured `background`
Worker handle goes stale whenever Chrome recycles the MV3 worker, while the
panel page survives (and its 2 s poll keeps the worker warm).
`support/runner.ts` wraps the patterns: `readStorage`, `panelRequest`
(real protocol messages), `pollFor` (deadline + last-value-on-timeout),
`readBadgeText`/`readBadgeTitle` (re-acquire the worker, unwrap both the
native `{text}` and the polyfill's raw-string shape).

## Headless verdict (verified empirically)

**Headless works, no X server or xvfb needed** — with the right launch flags.
Playwright version when verified: **1.65.1**, Chromium 159.0.8154.6
(`chromium-1255`), on Linux without any of this mattering locally (an X
display happened to exist; the tests do not use it):

- `channel: 'chromium'` + `headless: true` — **works**. Playwright uses the
  full `chromium` binary in the new headless mode; the MV3 service worker
  spawns immediately (first `serviceWorkers()` poll already sees it) and
  extension pages (`chrome-extension://…`) work.
- Default headless (the separate `chromium headless shell` binary Playwright
  installs for `headless: true` without a channel) — **does not load
  extensions at all**. This is the classic "extensions don't work headless"
  trap; `channel: 'chromium'` is what selects the full binary.
- `--disable-extensions` (which Playwright adds to every launch by default)
  does **not** block `--load-extension`; Chrome prioritises the explicit load
  flag. No override needed.

For CI (ubuntu-latest, no display) this means plain `pnpm e2e` is enough — no
`xvfb-run`, no headed fallback. If a future Playwright/Chromium regresses
this, the fallback is `xvfb-run -a pnpm e2e` with `headless: false` (the
runner image ships xvfb).

## Notes

- `playwright.config.ts` sets `workers: 1`, `fullyParallel: false`,
  `retries: 0`: extensions share one profile per persistent context and the
  suite is deliberately serial and deterministic. The runner specs raise the
  per-test timeout to 120 s (import → approve → run flows plus polls).
- The config also sets `NODE_ENV=test` (if unset) so that importing the
  `fixtures` package does not start its self-hosted listener on port 8765 —
  tests boot their own ephemeral portals.
- Extension-internal JS (`mini-extension/*.js`) runs in Chrome, so
  `eslint.config.mjs` gives those files browser globals instead of Node's.
- Test artifacts go to `test-results/` and `playwright-report/` (gitignored).
  CI uploads the report for 7 days on failure.
