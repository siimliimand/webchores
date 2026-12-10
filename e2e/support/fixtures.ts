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
 * Four extension fixtures:
 * - `extension` — env-aware (`E2E_EXTENSION_PATH`); used by the portal specs,
 *   which only need A browser with an extension loaded.
 * - `miniExtension` — pinned to the throwaway mini extension so the harness
 *   specs keep testing the HARNESS even when CI exports E2E_EXTENSION_PATH.
 * - `runnerExtension` — the real apps/extension build; every runner spec
 *   launches through this (the e2e variant built by `pnpm e2e:build-ext`).
 *   Seeds `onboardingSeenAt` through the service worker BEFORE the test body
 *   (add-onboarding): the guide auto-opens as a FULL SCREEN on a fresh
 *   profile, and these specs test the already-onboarded device — they open
 *   sidepanel.html expecting the status view.
 * - `runnerExtensionFresh` — the same launch WITHOUT the seed, so the
 *   onboarding spec sees the honest first run (the guide auto-open). Only
 *   the onboarding spec uses it; nothing else differs.
 */

/**
 * Marks the device as onboarded (the `{ seenAt: <ISO> }` shape of
 * onboarding/state.ts), through the just-launched service worker — the same
 * write the guide's finish/skip click makes. The storage driver and the
 * panel read the same chrome.storage.local, so the guide never auto-opens
 * in a seeded profile. EXPORTED for the two specs that launch the runner
 * extension DIRECTLY (bypassing the fixtures above): the runner-hold
 * restart test and the drafting spec's `draftingExtension` fixture —
 * without the seed their first fresh-profile panel open shows the guide
 * in place of the status view.
 */
export async function seedOnboardingSeen(extension: ExtensionSession): Promise<void> {
  await extension.background.evaluate(() =>
    chrome.storage.local.set({ onboardingSeenAt: { seenAt: new Date().toISOString() } }),
  )
}

export const test = base.extend<{
  extension: ExtensionSession
  miniExtension: ExtensionSession
  runnerExtension: ExtensionSession
  runnerExtensionFresh: ExtensionSession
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
      await seedOnboardingSeen(extension)
      await use(extension)
      await extension.context.close()
    },
    {},
  ],
  // Same launch, same build — ONLY the onboarding seed is skipped (the
  // first-run behaviour the onboarding spec tests).
  runnerExtensionFresh: [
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
