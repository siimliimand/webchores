import { defineConfig } from 'wxt'

/**
 * Permission policy (Final Plan "Permissions" table + design.md decision 8):
 *
 * - Required set is EXACTLY `storage alarms sidePanel scripting power offscreen`
 *   (no install warnings). It is pinned by src/manifest.test.ts — any addition
 *   or removal fails the build gate.
 * - Explicitly NOT requested: `debugger` (decision-log 001: ship without it),
 *   `notifications`, `tabs`, `tabGroups`, `webNavigation`, `background`
 *   (decision-log 001: spike 5 unsupported, assumed off). The manifest guard
 *   test asserts none of these appear anywhere in the built manifest.
 * - Site access is optional (`optional_host_permissions`) and requested
 *   per-site inside the approval click (design.md decision 8) — never at
 *   install time. Same for the optional `downloads` permission.
 */
const REQUIRED_PERMISSIONS = ['storage', 'alarms', 'sidePanel', 'scripting', 'power', 'offscreen'] as const

/**
 * Runner-host build flag (design.md decision 5: service worker first, the
 * offscreen document behind a flag). `OFFSCREEN_HOST=1 pnpm --filter
 * @bwa/extension build` compiles the constant to `true`, which keeps the
 * dynamic bootstrap import in the offscreen bundle; the DEFAULT build
 * compiles it to `false` and the bundler dead-code-eliminates the import
 * entirely (the bridge machinery never lands in background.js either — the
 * background imports its pieces behind the same constant).
 */
const OFFSCREEN_HOST = process.env.OFFSCREEN_HOST === '1'

/**
 * E2E build flag (see src/lib/e2eGrant.ts + e2e/README.md). Headless
 * Chromium cannot render extension permission prompts, so the e2e suite
 * cannot answer the approve click's `browser.permissions.request`.
 * `E2E_AUTO_GRANT=1 pnpm --filter @bwa/extension build` compiles the
 * constant to `true`, which makes the approve click resolve the request
 * immediately and lets the pre-run `permissions.contains` gate consult the
 * recorded approval records; the DEFAULT build compiles it to `false` and
 * the bundler dead-code-eliminates the guarded branches (production
 * behaviour is untouched). Output goes to `.output/chrome-mv3-e2e` — a
 * SEPARATE directory from the default build's `.output/chrome-mv3`
 * (see outDirTemplate below), so building one variant never replaces
 * the other (an e2e build must not clobber a production build a real
 * browser still has loaded).
 *
 * The e2e build ALSO adds one manifest `host_permissions` entry for the e2e
 * fixture domain (granted at load, no prompt): Chrome accepts dynamic
 * content-script registrations for origins without host permission but
 * silently never injects into them, so the run pages would stay dark. The
 * production manifest keeps ZERO host permissions.
 *
 * The e2e build also grants `downloads` AT INSTALL TIME (same reasoning, task
 * group 7): the auto-grant shim answers `permissions.contains` from the
 * recorded approvals, but the `chrome.downloads` API namespace itself only
 * exists once the permission is really granted — headless cannot prompt, so
 * without this the download hooks would never construct and the watch
 * method could not rename. The production build keeps `downloads` OPTIONAL
 * ONLY (the manifest guard pins that on the default build).
 */
const E2E_AUTO_GRANT = process.env.E2E_AUTO_GRANT === '1'

/**
 * The fixture domain the e2e workflows declare. Kept in sync BY COMMENT with
 * `E2E_PORTAL_HOSTNAME` in e2e/support/harness.ts (the harness maps it to
 * 127.0.0.1 inside the test browser via --host-resolver-rules; not imported
 * here so the extension build does not depend on e2e sources).
 */
export const E2E_PORTAL_HOSTNAME = 'portal.e2e.test'

/**
 * The PRODUCTION web origin added to the built manifest's
 * `externally_connectable.matches` (task 9.12). Design 15: ONE origin serves
 * the API and the web app, so the default is the SAME placeholder origin as
 * DEFAULT_BACKEND_URL (src/lib/config.ts) and they cannot drift apart. A
 * real deployment overrides it at BUILD time —
 * `PROD_WEB_ORIGIN=https://app.example.com pnpm --filter @bwa/extension build`.
 *
 * THIS FILE RUNS IN NODE ONLY (build time; src/manifest.test.ts mirrors the
 * same derivation) — the `process.env` read must never move into a bundled
 * module: `process` is undefined in browser contexts and crashes the service
 * worker at startup.
 */
const PROD_WEB_ORIGIN = (process.env.PROD_WEB_ORIGIN ?? 'https://backend.example.invalid').replace(/\/+$/, '')

/**
 * The DEFAULT backend origin injected into the bundle as
 * `__BWA_DEFAULT_BACKEND_URL__` (src/lib/config.ts; task 9.12's deployment,
 * decision 16's pairing user path). Design 15: ONE origin serves the API
 * and the web app, so a real deployment sets BOTH this and PROD_WEB_ORIGIN
 * — `PROD_WEB_ORIGIN=https://… BWA_DEFAULT_BACKEND_URL=https://… pnpm
 * --filter @bwa/extension build`. The default stays the SAME placeholder
 * origin as PROD_WEB_ORIGIN so unit tests, e2e and the manifest test are
 * untouched; WITHOUT the override a production install with no `backendUrl`
 * setting fetches an unresolvable domain and can never pair. THIS FILE RUNS
 * IN NODE ONLY (see above) — the `process.env` read must never move into a
 * bundled module.
 */
const BWA_DEFAULT_BACKEND_URL = (process.env.BWA_DEFAULT_BACKEND_URL ?? 'https://backend.example.invalid').replace(/\/+$/, '')

/**
 * Web-app origins allowed to message the extension (task 9.10 dev origins +
 * task 9.12 production origin). `externally_connectable` is a manifest KEY,
 * not a permission — it adds no install warning and the permission guard is
 * untouched. The production origin is added on the DEFAULT build only; the
 * e2e variant keeps exactly the dev origins (nothing in the e2e suite talks
 * to a production origin).
 */
const WEB_APP_ORIGINS = ['http://localhost:5173/*', 'http://127.0.0.1:5173/*']
const EXTERNALLY_CONNECTABLE_MATCHES = E2E_AUTO_GRANT ? WEB_APP_ORIGINS : [...WEB_APP_ORIGINS, `${PROD_WEB_ORIGIN}/*`]

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  // One output directory PER VARIANT (see E2E_AUTO_GRANT above): the e2e
  // build lands in `.output/chrome-mv3-e2e`, the default (production)
  // build stays in `.output/chrome-mv3`, so `pnpm e2e` can no longer
  // clobber a production build loaded unpacked in a real browser.
  // `outDirTemplate` is the leaf directory WXT appends to `outDir`
  // (default `{{browser}}-mv{{manifestVersion}}{{modeSuffix}}`); keeping
  // `{{modeSuffix}}` preserves the dev server's `-dev` suffix.
  outDirTemplate: `chrome-mv3${E2E_AUTO_GRANT ? '-e2e' : ''}{{modeSuffix}}`,
  vite: () => ({
    define: {
      OFFSCREEN_HOST: OFFSCREEN_HOST ? 'true' : 'false',
      E2E_AUTO_GRANT: E2E_AUTO_GRANT ? 'true' : 'false',
      __BWA_DEFAULT_BACKEND_URL__: JSON.stringify(BWA_DEFAULT_BACKEND_URL),
    },
  }),
  manifest: {
    name: 'Browser Workflow Automation',
    // The badge host surface (task 4.12): WITHOUT an `action` manifest key
    // `chrome.action` is undefined and every applyBadge call is a silent
    // no-op — found by the e2e runner specs (an empty action shows the
    // default toolbar icon and adds no install warning).
    action: {},
    // E2E build only: `downloads` granted at load so the real API exists
    // (see above). The DEFAULT build's required set is EXACTLY the six
    // permissions, pinned by src/manifest.test.ts.
    permissions: E2E_AUTO_GRANT ? [...REQUIRED_PERMISSIONS, 'downloads'] : [...REQUIRED_PERMISSIONS],
    optional_permissions: ['downloads'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    // E2E build only: the fixture domain as an install-time grant so the
    // dynamically registered in-page script actually injects (see above).
    ...(E2E_AUTO_GRANT ? { host_permissions: [`*://*.${E2E_PORTAL_HOSTNAME}/*`] } : {}),
    externally_connectable: {
      // Dev origins always + the production web origin on the default build
      // (see WEB_APP_ORIGINS above). Variant-pinned by src/manifest.test.ts.
      matches: EXTERNALLY_CONNECTABLE_MATCHES,
    },
  },
})
