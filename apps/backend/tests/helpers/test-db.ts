import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { Pool } from 'pg'
import { createDb } from '../../src/db/client.js'

/**
 * Test database mechanism (deterministic):
 *
 * - Base server comes from TEST_DATABASE_URL or DATABASE_URL. If neither is
 *   set, the suite SKIPS LOUDLY (console warning during collection) so the
 *   rest of the monorepo never blocks on Postgres.
 * - Every test file creates its OWN database (bwa_test_<label>) from that
 *   server: drop → create → apply ./drizzle migrations. No cross-file races,
 *   no truncation ordering, parallel vitest forks stay isolated.
 * - teardown drops the database again.
 */

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url))

export function resolveBaseDatabaseUrl(): string | null {
  const url = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? null
  return url && url.length > 0 ? url : null
}

/** Static skip flag for describe.skipIf — evaluated once per test file. */
export const hasTestDatabase = resolveBaseDatabaseUrl() !== null

export interface TestDatabase {
  url: string
  db: ReturnType<typeof createDb>
  teardown(): Promise<void>
}

export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const base = resolveBaseDatabaseUrl()
  if (!base) throw new Error('no database configured — call describe.skipIf(hasTestDatabase) first')

  const dbName = `bwa_test_${label.replace(/[^a-z0-9_]/gi, '_').toLowerCase()}_${randomUUID().slice(0, 8)}`
  const adminUrl = new URL(base)
  adminUrl.pathname = '/postgres'

  const admin = new Pool({ connectionString: adminUrl.toString(), max: 1 })
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
    await admin.query(`CREATE DATABASE "${dbName}"`)
  } finally {
    await admin.end()
  }

  const url = new URL(base)
  url.pathname = `/${dbName}`
  const pool = new Pool({ connectionString: url.toString(), max: 10 })
  const db = createDb(pool)
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER })

  return {
    url: url.toString(),
    db,
    async teardown() {
      await pool.end()
      const cleanup = new Pool({ connectionString: adminUrl.toString(), max: 1 })
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)
      } finally {
        await cleanup.end()
      }
    },
  }
}
