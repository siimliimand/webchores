import { defineConfig } from 'wxt'
import { googleClientId } from './src/buildConfig/googleClientId'

/**
 * Permission policy (Final Plan "Permissions" table + design.md decision 8):
 *
 * - Required set is EXACTLY `storage alarms sidePanel scripting power offscreen activeTab`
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
const REQUIRED_PERMISSIONS = ['storage', 'alarms', 'sidePanel', 'scripting', 'power', 'offscreen', 'activeTab'] as const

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
 * Store-thin build flag (add-store-thin-build tasks 1.5 + proposal: the thin
 * build ships "with no recorder and no AI"; design.md decision 1). `STORE_THIN=1
 * pnpm --filter @bwa/extension build` compiles the constant to `true` and:
 *
 * - builds to `.output/chrome-mv3-store` (see outDirTemplate below — a third
 *   variant directory next to `-e2e`, so no variant clobbers another);
 * - EXCLUDES the recorder entrypoints from the build via WXT's
 *   `filterEntrypoints` (supported in wxt 0.21.5: an inclusion list — when
 *   set, ONLY the named entrypoints are built, so the unlisted recorder
 *   capture pair `recorder-capture`/`recorder-observe` never reaches the
 *   output; per-entrypoint `include`/`exclude` options are browser-keyed and
 *   cannot distinguish variants). The guided-builder frame script
 *   (`builder-frame`, add-guided-builder) is likewise ABSENT from the list —
 *   the builder depends on the drafting routes and folds with them (its
 *   background wiring compiles to null under the same flag).
 * - compiles the recorder session wiring (background.ts) and the recorder UI
 *   (App.tsx) away: every gate reads the same compile-time constant, the
 *   DEFAULT build folds it to `false` and keeps the recorder byte-for-byte,
 *   and the store build folds it to `true` so the bundler dead-code-eliminates
 *   the recorder-only modules (session/draft/plainLanguage/…) and their
 *   imports entirely.
 *
 * The DEFAULT build (dev/soak) keeps the recorder fully functional — its
 * behaviour is unchanged, and the recorder module tests keep passing.
 */
const STORE_THIN = process.env.STORE_THIN === '1'

/**
 * The Google client id (task 6.1 of add-condition-paths-tabs-and-google-files,
 * design decision 10): a build setting, one client per extension id, from the
 * environment or the repo-root `.env`. A build without one fails unless it is
 * the store-thin build or says `BWA_NO_GOOGLE=1` (see src/buildConfig/googleClientId.ts).
 * Without it there is NO `identity` permission, NO `oauth2` key and the panel
 * shows no Google choice.
 */
const GOOGLE_CLIENT_ID = googleClientId({ env: process.env, cwd: process.cwd() })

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
 * the API and the web app, so the default is the production origin itself
 * (`https://webchores.com`), the SAME origin as DEFAULT_BACKEND_URL
 * (src/lib/config.ts), and they cannot drift apart. A future move overrides
 * it at BUILD time —
 * `PROD_WEB_ORIGIN=https://app.example.com pnpm --filter @bwa/extension build`.
 *
 * THIS FILE RUNS IN NODE ONLY (build time; src/manifest.test.ts mirrors the
 * same derivation) — the `process.env` read must never move into a bundled
 * module: `process` is undefined in browser contexts and crashes the service
 * worker at startup.
 */
const PROD_WEB_ORIGIN = (process.env.PROD_WEB_ORIGIN ?? 'https://webchores.com').replace(/\/+$/, '')

/**
 * The DEFAULT backend origin injected into the bundle as
 * `__BWA_DEFAULT_BACKEND_URL__` (src/lib/config.ts; task 9.12's deployment,
 * decision 16's pairing user path). Design 15: ONE origin serves the API
 * and the web app, so a real deployment sets BOTH this and PROD_WEB_ORIGIN
 * — `PROD_WEB_ORIGIN=https://… BWA_DEFAULT_BACKEND_URL=https://… pnpm
 * --filter @bwa/extension build`. The default is the production origin
 * itself (`https://webchores.com`), the SAME origin as PROD_WEB_ORIGIN and
 * src/lib/config.ts's fallback, so they cannot drift apart; the build-time
 * env override still exists and still takes precedence for a future move.
 * THIS FILE RUNS IN NODE ONLY (see above) — the `process.env` read must
 * never move into a bundled module.
 */
const BWA_DEFAULT_BACKEND_URL = (process.env.BWA_DEFAULT_BACKEND_URL ?? 'https://webchores.com').replace(/\/+$/, '')

/**
 * Web-app origins allowed to message the extension (task 9.10 dev origins +
 * task 9.12 production origin). `externally_connectable` is a manifest KEY,
 * not a permission — it adds no install warning and the permission guard is
 * untouched. The production origin is added on the DEFAULT build only; the
 * e2e variant keeps exactly the dev origins (nothing in the e2e suite talks
 * to a production origin).
 */
const WEB_APP_ORIGINS = ['http://localhost:5173/*', 'http://127.0.0.1:5173/*']
// The e2e variant also allows localhost on any port, where the spec serves the real web app (the connect page).
const EXTERNALLY_CONNECTABLE_MATCHES = E2E_AUTO_GRANT
  ? [...WEB_APP_ORIGINS, 'http://localhost/*']
  : [...WEB_APP_ORIGINS, `${PROD_WEB_ORIGIN}/*`]

export default defineConfig({
  srcDir: 'src',
  // The bundled sample workflow for the store build (add-store-thin-build
  // tasks 1.1/1.2, pinned in the build output by src/manifest.test.ts).
  // WXT resolves `publicDir` against the PROJECT ROOT, not `srcDir`
  // (wxt 0.21.x resolve-config), so the default would be `<root>/public`
  // and an unqualified 'public' would silently drop the file from the
  // built package — the path must be spelled relative to the root.
  publicDir: 'src/public',
  modules: ['@wxt-dev/module-react'],
  // One output directory PER VARIANT (see E2E_AUTO_GRANT / STORE_THIN above):
  // the e2e build lands in `.output/chrome-mv3-e2e`, the store-thin build in
  // `.output/chrome-mv3-store`, the default (production) build stays in
  // `.output/chrome-mv3`, so no variant ever replaces another (an e2e or
  // store build must not clobber a production build a real browser still
  // has loaded).
  // `outDirTemplate` is the leaf directory WXT appends to `outDir`
  // (default `{{browser}}-mv{{manifestVersion}}{{modeSuffix}}`); keeping
  // `{{modeSuffix}}` preserves the dev server's `-dev` suffix.
  outDirTemplate: `chrome-mv3${E2E_AUTO_GRANT ? '-e2e' : ''}${STORE_THIN ? '-store' : ''}{{modeSuffix}}`,
  // Store-thin build only (see STORE_THIN above): an INCLUSION list — WXT
  // builds exactly these entrypoints and skips the rest, dropping the
  // recorder capture pair (`recorder-capture`/`recorder-observe`, unlisted
  // scripts dynamically registered during recording sessions) from the
  // output. All other entrypoints are listed explicitly so the runner,
  // downloads, sign-in and side panel keep shipping. Unset on the default
  // and e2e builds (everything builds, recorder included).
  ...(STORE_THIN ? { filterEntrypoints: ['background', 'blob-catch', 'inpage', 'offscreen', 'sidepanel'] } : {}),
  vite: () => ({
    define: {
      OFFSCREEN_HOST: OFFSCREEN_HOST ? 'true' : 'false',
      E2E_AUTO_GRANT: E2E_AUTO_GRANT ? 'true' : 'false',
      STORE_THIN: STORE_THIN ? 'true' : 'false',
      GOOGLE_ENABLED: GOOGLE_CLIENT_ID !== '' ? 'true' : 'false',
      __BWA_DEFAULT_BACKEND_URL__: JSON.stringify(BWA_DEFAULT_BACKEND_URL),
    },
  }),
  manifest: {
    name: 'WebChores: Browser Workflow Automation',
    // The Web Store requires it and shows it as the listing's summary (132 characters at most).
    description: 'Automate simple read-only browser tasks on a schedule, on your own computer, in your own Chrome. No account required.',
    // The badge host surface (task 4.12): WITHOUT an `action` manifest key
    // `chrome.action` is undefined and every applyBadge call is a silent
    // no-op — found by the e2e runner specs (the action shows the
    // default toolbar icon and adds no install warning).
    // The title is the tooltip until the first badge call; keep it in step with
    // IDLE_TITLE in src/lib/badge.ts.
    action: { default_title: 'Open WebChores' },
    // E2E build only: `downloads` granted at load so the real API exists
    // (see above). The DEFAULT build's required set is EXACTLY the six
    // permissions, pinned by src/manifest.test.ts.
    permissions: E2E_AUTO_GRANT ? [...REQUIRED_PERMISSIONS, 'downloads'] : [...REQUIRED_PERMISSIONS],
    // `identity` only with a Google client id: asked for when the user first connects Google.
    optional_permissions: GOOGLE_CLIENT_ID !== '' ? ['downloads', 'identity'] : ['downloads'],
    ...(GOOGLE_CLIENT_ID !== ''
      ? { oauth2: { client_id: GOOGLE_CLIENT_ID, scopes: ['https://www.googleapis.com/auth/drive.file'] } }
      : {}),
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    // E2E build only: the fixture domain as an install-time grant so the
    // dynamically registered in-page script actually injects (see above), plus
    // the Anthropic drafting provider origin (add-own-ai-drafting task 5.3):
    // headless cannot answer the key form's `permissions.request` prompt, and
    // with the origin granted at load the whole key-settings flow (request →
    // contains → the provider fetch itself) takes its real granted path with
    // no prompt and no CORS — the e2e drafting spec serves the fake provider
    // on that origin through the harness's host-resolver mapping. The pattern
    // is exactly the `downloads` grant above: a manifest KEY on the e2e
    // variant only; the production manifest keeps it OPTIONAL ONLY (pinned by
    // src/manifest.test.ts, which never runs against this variant).
    ...(E2E_AUTO_GRANT
      ? { host_permissions: [`*://*.${E2E_PORTAL_HOSTNAME}/*`, 'https://api.anthropic.com/*', 'http://localhost/*'] }
      : {}),
    externally_connectable: {
      // Dev origins always + the production web origin on the default build
      // (see WEB_APP_ORIGINS above). Variant-pinned by src/manifest.test.ts.
      matches: EXTERNALLY_CONNECTABLE_MATCHES,
    },
  },
})
