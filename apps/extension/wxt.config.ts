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

export default defineConfig({
  srcDir: 'src',
  modules: ['@wxt-dev/module-react'],
  vite: () => ({
    define: {
      OFFSCREEN_HOST: OFFSCREEN_HOST ? 'true' : 'false',
    },
  }),
  manifest: {
    name: 'Browser Workflow Automation',
    permissions: [...REQUIRED_PERMISSIONS],
    optional_permissions: ['downloads'],
    optional_host_permissions: ['http://*/*', 'https://*/*'],
    externally_connectable: {
      // Web-app DEV origin only. The production origin is added here when the
      // backend deploys (apps/backend deployment, task group 9); it is a
      // manifest key, not a permission, so it adds no install warning
      // (design.md decision 10 / risks).
      matches: ['http://localhost:5173/*', 'http://127.0.0.1:5173/*'],
    },
  },
})
