import { test as base, expect } from '@playwright/test'

import {
  MINI_EXTENSION_PATH,
  launchWithExtension,
  resolveExtensionPath,
  resolveRunnerExtensionPath,
  startPortal,
  type ExtensionSession,
  type Portal,
} from './harness.js'

/**
 * Each test gets its own freshly launched extension context and its own
 * fixture portal instance (equivalent to beforeEach/afterEach boot/teardown).
 *
 * Three extension fixtures:
 * - `extension` — env-aware (`E2E_EXTENSION_PATH`); used by the portal specs,
 *   which only need A browser with an extension loaded.
 * - `miniExtension` — pinned to the throwaway mini extension so the harness
 *   specs keep testing the HARNESS even when CI exports E2E_EXTENSION_PATH.
 * - `runnerExtension` — the real apps/extension build; every runner spec
 *   launches through this (the e2e variant built by `pnpm e2e:build-ext`).
 */
export const test = base.extend<{
  extension: ExtensionSession
  miniExtension: ExtensionSession
  runnerExtension: ExtensionSession
  portal: Portal
}>({
  extension: [
    async ({}, use) => {
      const extension = await launchWithExtension(resolveExtensionPath())
      await use(extension)
      await extension.context.close()
    },
    // Declared per test, not auto: tests that never mention `extension` do
    // not pay for a browser launch.
    {},
  ],
  miniExtension: [
    async ({}, use) => {
      const extension = await launchWithExtension(MINI_EXTENSION_PATH)
      await use(extension)
      await extension.context.close()
    },
    {},
  ],
  runnerExtension: [
    async ({}, use) => {
      const extension = await launchWithExtension(resolveRunnerExtensionPath())
      await use(extension)
      await extension.context.close()
    },
    {},
  ],
  portal: [
    async ({}, use) => {
      const portal = await startPortal()
      await use(portal)
      await portal.close()
    },
    {},
  ],
})

export { expect }
