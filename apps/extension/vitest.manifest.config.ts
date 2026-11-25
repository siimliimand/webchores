import { defineConfig } from 'vitest/config'

/**
 * Integration test for the built manifest: asserts the permission policy of
 * `.output/chrome-mv3/manifest.json`. Run AFTER `pnpm --filter @bwa/extension
 * build` via `pnpm --filter @bwa/extension test:manifest` (CI runs it
 * explicitly; it is deliberately not part of the default `test` script).
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/manifest.test.ts'],
  },
})
