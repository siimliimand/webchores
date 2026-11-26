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
 * behaviour is untouched). Output goes to the same `.output/chrome-mv3`
 * directory — building one variant replaces the other.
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

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    define: {
      OFFSCREEN_HOST: OFFSCREEN_HOST ? 'true' : 'false',
      E2E_AUTO_GRANT: E2E_AUTO_GRANT ? 'true' : 'false',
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
      // Web-app DEV origin only. The production origin is added here when the
      // backend deploys (apps/backend deployment, task group 9); it is a
      // manifest key, not a permission, so it adds no install warning
      // (design.md decision 10 / risks).
      matches: ['http://localhost:5173/*', 'http://127.0.0.1:5173/*'],
    },
  },
})
