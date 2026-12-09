import { defineConfig } from 'vitest/config'

/**
 * Default unit-test config: pure Node, no browser runtime. Store tests run
 * against the MemoryDriver only; src/manifest.test.ts needs a `wxt build`
 * first and therefore lives in vitest.manifest.config.ts (`test:manifest`).
 * Component tests (sidepanel .tsx) opt into jsdom per file with the
 * `// @vitest-environment jsdom` pragma.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    exclude: ['src/manifest.test.ts'],
  },
})
