import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      'packages/workflow-schema/vitest.config.ts',
      'packages/interpreter/vitest.config.ts',
      'packages/drafting/vitest.config.ts',
      'fixtures/vitest.config.ts',
      'apps/extension/vitest.config.ts',
      'apps/web/vitest.config.ts',
      'apps/backend/vitest.config.ts',
    ],
  },
})
