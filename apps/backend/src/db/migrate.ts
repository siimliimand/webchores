import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { fileURLToPath } from 'node:url'
import { createDb, createPool } from './client.js'
import { loadDatabaseUrl } from '../env.js'

/**
 * Applies the committed SQL migrations in ./drizzle to DATABASE_URL.
 * Run with `pnpm db:migrate`. Deploy (9.12) runs this before boot —
 * migrations are never applied automatically at server start.
 */
async function main(): Promise<void> {
  const databaseUrl = loadDatabaseUrl()
  const pool = createPool(databaseUrl)
  const db = createDb(pool)
  try {
    const migrationsFolder = fileURLToPath(new URL('../../drizzle', import.meta.url))
    await migrate(db, { migrationsFolder })
    console.log(`migrations applied to ${redactUrl(databaseUrl)}`)
  } finally {
    await pool.end()
  }
}

function redactUrl(url: string): string {
  try {
    const parsed = new URL(url)
    parsed.password = '***'
    return parsed.toString()
  } catch {
    return '(redacted)'
  }
}

await main()
