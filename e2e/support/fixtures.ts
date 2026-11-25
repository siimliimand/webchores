import { test as base, expect } from '@playwright/test'

import {
  launchWithExtension,
  resolveExtensionPath,
  startPortal,
  type ExtensionSession,
  type Portal,
} from './harness.js'

/**
 * Each test gets its own freshly launched extension context and its own
 * fixture portal instance (equivalent to beforeEach/afterEach boot/teardown).
 */
export const test = base.extend<{ extension: ExtensionSession; portal: Portal }>({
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
