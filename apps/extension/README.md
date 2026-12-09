# @bwa/extension

The browser extension (WXT, MV3): React side panel, service-worker runner
host, on-device stores and the chrome PageAdapter. Implemented across task
groups 4–8 of `add-core-runner`.

## Layout

- `wxt.config.ts` — manifest config. The required permission set is pinned by
  `src/manifest.test.ts` (see below).
- `src/entrypoints/` — `background.ts` (message router + lifecycle hooks) and
  `sidepanel/` (React UI).
- `src/lib/` — `protocol.ts` (message unions + guards), `storage.ts`
  (`StorageDriver` seam), `stores.ts` (on-device stores), `errors.ts`.
- `src/host/` — runner-host seams (`rebuildSchedules`, `recoverRuns`); the
  implementations land with task groups 5–6.

## Commands

```sh
pnpm --filter @bwa/extension dev          # dev server, load .output/chrome-mv3 unpacked
pnpm --filter @bwa/extension build        # production build → .output/chrome-mv3
pnpm --filter @bwa/extension typecheck    # wxt prepare + tsc --noEmit
pnpm --filter @bwa/extension test         # unit tests (pure Node, MemoryDriver)
pnpm --filter @bwa/extension test:manifest  # AFTER a build: asserts the manifest permission policy
```

## Conventions

- Store logic depends only on the injected `StorageDriver`; unit tests run
  against `MemoryDriver` with no browser runtime.
- Message shapes live in `src/lib/protocol.ts` — pure types + `isMessage`
  guards, shared by every context.
- zod runs jitless via the schema package's entry import (extension pages
  forbid `eval`/`new Function`; design.md decision 3).
- Permissions policy: `storage alarms sidePanel scripting power offscreen`
  required; `downloads` + site access optional, requested per site in the
  approval click (design.md decision 8) and the backend origin in the
  Account section's Pair / "Sync now" / Restore clicks (task 9.12: the
  service worker may fetch the backend only once Chrome granted the
  optional host permission, and the ask must run inside the click gesture).
  Never add `debugger`, `notifications`,
  `tabs`, `tabGroups`, `webNavigation` or `background` — the manifest guard
  test fails the build.
- Origins: `externally_connectable.matches` allows the web-app dev origins
  (`localhost:5173`, `127.0.0.1:5173`) on every build, plus the PRODUCTION
  web origin on the default build (task 9.12; override at build time with
  `PROD_WEB_ORIGIN=<origin> pnpm --filter @bwa/extension build`, default is
  the same placeholder origin as `DEFAULT_BACKEND_URL` in `src/lib/config.ts`
  — design 15: one origin serves API + web). It is a manifest KEY, not a
  permission — no install-warning change; `src/manifest.test.ts` pins the
  per-variant origin lists. The e2e build (`E2E_AUTO_GRANT=1`) keeps the dev
  origins only.
- Default backend origin: `DEFAULT_BACKEND_URL` in `src/lib/config.ts` is
  injectable at build time the same way —
  `BWA_DEFAULT_BACKEND_URL=<origin> pnpm --filter @bwa/extension build`
  compiles it into the bundle (task 9.12: a store install with no
  `backendUrl` setting could never pair against the placeholder; decision
  16 makes import + pairing the store user path). The default stays the
  placeholder so unit tests, e2e and the manifest test are untouched; set
  it together with `PROD_WEB_ORIGIN` (design 15: one origin serves API +
  web).
- Uninstall deregistration (task 9.12): while paired the background points
  `chrome.runtime.setUninstallURL` at the backend's capability route
  (`src/lib/uninstall.ts` → `GET /api/v1/devices/uninstall?token=…`), so
  removing the extension deregisters the device server-side; the URL is
  cleared when pairing is revoked. Pure decision logic is unit-tested;
  Chrome requires https and ≤255 characters (the 43-char device token fits).
