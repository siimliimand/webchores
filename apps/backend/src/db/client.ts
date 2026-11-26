import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import { Pool } from 'pg'
import * as schema from './schema.js'

/** The Drizzle instance type used across the backend. */
export type Db = NodePgDatabase<typeof schema>

/**
 * Factories instead of a module-level singleton: main.ts wires the real pool,
 * tests create isolated pools per database. No module reads env at import time.
 */
export function createPool(databaseUrl: string): Pool {
  return new Pool({
    connectionString: databaseUrl,
    // One VM, one app: a modest pool is plenty and keeps Ubicloud happy.
    max: 10,
  })
}

export function createDb(pool: Pool): Db {
  return drizzle(pool, { schema })
}
