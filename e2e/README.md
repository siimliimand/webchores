# End-to-end tests

Playwright harness that loads an unpacked MV3 extension into Chromium and runs
it against the fixture portal. This is the "packaged extension against the
fixture portal" test layer from the design (decision 2) — the layer that
proves the interpreter's rules hold in a real Chrome, not just in jsdom.

## Run

```sh
pnpm e2e                        # from the repo root (serial, one browser)
pnpm --filter @bwa/e2e test     # same thing, scoped to this workspace
pnpm --filter @bwa/e2e typecheck
```

First run needs the browser binary (CI does this in the `e2e` job):

```sh
pnpm --filter @bwa/e2e exec playwright install --with-deps chromium
```

## How the harness works

`support/harness.ts`:

- **`launchWithExtension(extensionPath)`** launches a persistent context with
  `--load-extension=<path>` and `--disable-extensions-except=<path>`. A
  persistent context is mandatory — extensions do not load in a normal
  browser context. Every test gets its own fresh context and portal (see
  `support/fixtures.ts`), which is the same lifecycle as
  beforeEach/afterEach, expressed as Playwright fixtures.
- **`getBackground(context)`** returns the extension's MV3 background service
  worker: it takes `context.serviceWorkers()` (which only ever contains
  service workers) filtered to `chrome-extension://` URLs and otherwise waits
  for the `serviceworker` event. The extension id is discovered from the
  worker URL's host — no hardcoded id, they are random per load.
- **`startPortal()`** imports `createApp()` from the `fixtures` workspace
  package (exposed as TS source through its `exports` map) and serves it on
  an ephemeral `127.0.0.1` port. Each test boots and closes its own instance.

## The extension under test: `E2E_EXTENSION_PATH`

By default the harness loads `support/mini-extension/` — a throwaway MV3
extension (`background.service_worker`, `action` popup, `storage` permission)
whose only job is to prove the harness can load a real extension today: its
service worker starts, its install-time `chrome.storage` write lands, its
popup page opens, and worker messaging round-trips.

Task group 4 replaces it with the real build without touching the harness:

```sh
E2E_EXTENSION_PATH=../../apps/extension/.output/chrome-mv3 pnpm e2e
```

(Paths resolve relative to `e2e/`.) The mini-extension specs will fail under
the real extension — by design; runner-specific specs replace them.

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
  suite is deliberately serial and deterministic.
- The config also sets `NODE_ENV=test` (if unset) so that importing the
  `fixtures` package does not start its self-hosted listener on port 8765 —
  tests boot their own ephemeral portals.
- Extension-internal JS (`mini-extension/*.js`) runs in Chrome, so
  `eslint.config.mjs` gives those files browser globals instead of Node's.
- Test artifacts go to `test-results/` and `playwright-report/` (gitignored).
  CI uploads the report for 7 days on failure.
