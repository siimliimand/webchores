import { describe, expect, it } from 'vitest'
import { hasTestDatabase } from './helpers/test-db.js'

/**
 * Always runs (no database needed). When the DB-backed suites are skipped,
 * this is the loud, un-missable explanation in the test output — vitest
 * discards module-scope console logs of skipped files, so the warning lives
 * inside this sentinel test.
 */
describe('integration test database', () => {
  it('states loudly whether the Postgres-backed suites run', () => {
    if (!hasTestDatabase) {
      console.log(
        '\n' +
          '====================================================================\n' +
          '[backend] SKIPPING 4 integration test files (18 tests): no Postgres.\n' +
          '[backend] Start one:  docker compose -f apps/backend/docker-compose.dev.yml up -d postgres\n' +
          '[backend] Then run:   TEST_DATABASE_URL=postgres://bwa:bwa@localhost:54321/bwa_dev pnpm test\n' +
          '====================================================================',
      )
    }
    expect(typeof hasTestDatabase).toBe('boolean')
  })
})
