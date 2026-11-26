import { defineConfig } from 'vitest/config'

/**
 * Integration tests run against a real Postgres (docker compose up -d).
 * When no test database is reachable the whole suite skips loudly instead
 * of failing, so unrelated work never blocks on the database.
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Each test file gets its own isolated database; tests truncate their
    // tables between cases (see tests/helpers/test-db.ts).
    pool: 'forks',
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Verbose so the database-skip sentinel's explanation (and per-test
    // results) always surface in CI-style output, pass or skip.
    reporters: ['verbose'],
  },
})
