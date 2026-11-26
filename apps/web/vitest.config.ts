import { defineConfig } from 'vitest/config'

/**
 * Pure Node like apps/extension's default unit-test config: the decision
 * logic in src/lib must stay import-safe without a browser runtime. The
 * component is a thin renderer; its correctness lands in e2e later.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
})
