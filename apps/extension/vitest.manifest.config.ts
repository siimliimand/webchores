import { defineConfig } from 'vitest/config'

/**
 * Integration tests for the BUILT extension: manifest.test.ts pins the
 * permission policy of `.output/chrome-mv3/manifest.json`, bundle.test.ts
 * pins "no eval / new Function / remote script URLs" across the built
 * files (harden-for-public-launch task 2.3). Run AFTER
 * `pnpm --filter @bwa/extension build` via `pnpm --filter @bwa/extension
 * test:manifest` (CI runs it explicitly; it is deliberately not part of
 * the default `test` script).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/manifest.test.ts', 'src/bundle.test.ts'],
  },
})
