import { defineConfig } from '@playwright/test'

// Importing `fixtures` executes fixtures/src/server.ts, whose bottom branch
// self-hosts on PORT unless it is running under a test runner. Tests boot
// their own ephemeral portals via createApp().
process.env.NODE_ENV ??= 'test'

/**
 * One browser at a time: extensions live in a persistent profile, so parallel
 * workers would each need their own loaded extension. Keep everything serial.
 */
export default defineConfig({
  testDir: 'tests',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  forbidOnly: !!process.env.CI,
})
