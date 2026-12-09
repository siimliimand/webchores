import { eq, ilike } from 'drizzle-orm'
import type { Pool } from 'pg'
import { createDb, createPool, type Db } from '../src/db/client.js'
import { pilotAccounts, user } from '../src/db/schema.js'
import { loadDatabaseUrl } from '../src/env.js'

/**
 * Shared helpers for the three pilot operator CLIs (pilot-record.ts,
 * support-log.ts, gate-report.ts — add-pilot-instrumentation tasks 1.2/2.3).
 * One home for what the three must never disagree on, so their behavior
 * cannot drift apart:
 *
 * - argument failures print `error: <message>` (plus the caller's usage when
 *   one is passed) and exit 1 — never a stack trace for an expected failure;
 * - dates accept `YYYY-MM-DD` (UTC midnight) or a full ISO instant on the way
 *   in, and print as `YYYY-MM-DD` (UTC) on the way out;
 * - `--email` resolves EXACTLY against the auth `user` table (case
 *   sensitive), with close candidates listed when nothing matches;
 * - DATABASE_URL is resolved only when a command actually runs — `--help`
 *   never touches the environment or the database.
 *
 * These scripts run ON THE SERVER with the production env (DATABASE_URL in
 * /etc/bwa/bwa.env); there is no HTTP route and no auth surface behind them.
 */

/** Print `error: <message>` (plus the usage text when given) and exit 1. */
export function fail(message: string, usageText?: string): never {
  console.error(`error: ${message}`)
  if (usageText !== undefined) console.error(`\n${usageText}`)
  process.exit(1)
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/

/**
 * Operator date input: `YYYY-MM-DD` → that day's UTC midnight, anything else
 * → parsed as a full ISO instant. `label` names the flag in error messages
 * (`--start`, `--paid`, …). 2026-02-31 and friends fail (round-trip check).
 */
export function parseDateInput(label: string, raw: string): Date {
  const text = raw.trim()
  if (DATE_ONLY.test(text)) {
    const year = Number(text.slice(0, 4))
    const month = Number(text.slice(5, 7))
    const day = Number(text.slice(8, 10))
    const date = new Date(Date.UTC(year, month - 1, day))
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
      fail(`${label} "${raw}" is not a real calendar date`)
    }
    return date
  }
  const instant = new Date(text)
  if (Number.isNaN(instant.getTime())) {
    fail(`${label} "${raw}" is neither YYYY-MM-DD nor a full ISO instant`)
  }
  return instant
}

/** A Date as `YYYY-MM-DD` (UTC) — the only date shape these CLIs print. */
export function formatDateUtc(date: Date): string {
  return date.toISOString().slice(0, 10)
}

/** Today's date at UTC midnight — the default day for operator writes. */
export function todayUtc(): Date {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Milliseconds in one day (window arithmetic for `--days`). */
export { DAY_MS }

/**
 * Strict whole-number parse for money amounts and minutes (`--amount`,
 * `--minutes`, …): no units, no decimals, no blanks.
 */
export function parseInteger(label: string, raw: string): number {
  const text = raw.trim()
  if (!/^[+-]?\d+$/.test(text)) fail(`${label} must be a whole number, got "${raw}"`)
  return Number(text)
}

/** USD as `$30` / `-$15` (net sums, prices). */
export function formatMoney(dollars: number): string {
  return dollars < 0 ? `-$${Math.abs(dollars)}` : `$${dollars}`
}

/** A payment entry amount echoed verbatim as `+15` / `-15` (whole dollars). */
export function formatSignedAmount(dollars: number): string {
  return dollars < 0 ? String(dollars) : `+${dollars}`
}

/** Payment/correction ids are Postgres uuids; validated before any query so a typo cannot surface as a raw driver error. */
export function isUuid(raw: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw.trim())
}

/**
 * Iterate `--flag value` pairs, failing when a flag has no value. `--help`
 * anywhere prints the caller's usage and exits 0 before anything else runs.
 * Repeating a flag keeps the last value (harmless, honest).
 */
export function forEachFlag(argv: string[], usageText: string, handle: (flag: string, value: string) => void): void {
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (flag === undefined) break
    if (flag === '--help' || flag === '-h') {
      console.log(usageText)
      process.exit(0)
    }
    const value = argv[i + 1]
    if (value === undefined) fail(`${flag} needs a value`, usageText)
    handle(flag, value)
    i += 1
  }
}

/** Resolve DATABASE_URL and open a pool. Only called on a real run — never for `--help`. Call `pool.end()` in a finally. */
export function openDb(): { db: Db; pool: Pool } {
  const pool = createPool(readDatabaseUrl())
  return { db: createDb(pool), pool }
}

function readDatabaseUrl(): string {
  try {
    return loadDatabaseUrl()
  } catch {
    fail('DATABASE_URL is not set — export it first (on the server it lives in /etc/bwa/bwa.env)')
  }
}

/**
 * Piping a listing into `head` or `grep -m1` closes stdout early; Node would
 * otherwise crash with an EPIPE stack trace on a perfectly normal pipeline.
 */
export function tolerateBrokenPipe(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') process.exit(0)
      throw error
    })
  }
}

/** The account an operator `--email` resolved to. */
export interface OperatorAccount {
  id: string
  email: string
  name: string
}

/**
 * Resolve `--email` to a `user` row by EXACT match (case-sensitive — the
 * same spelling the web app stores). When nothing matches, close
 * (case-insensitive) candidates are listed so a typo is obvious without a
 * second hand-run query.
 */
export async function resolveUserByEmail(db: Db, email: string): Promise<OperatorAccount> {
  const exact = await db
    .select({ id: user.id, email: user.email, name: user.name })
    .from(user)
    .where(eq(user.email, email))
    .limit(1)
  const found = exact[0]
  if (found) return found
  const close = await db.select({ email: user.email }).from(user).where(ilike(user.email, email)).limit(5)
  const hint = close.length > 0 ? ` — close matches: ${close.map((row) => row.email).join(', ')}` : ''
  fail(`no user row with email "${email}" (matched exactly, case-sensitive)${hint}`)
}

/** A `pilot_accounts` row as the database returned it. */
export type PilotRecordRow = typeof pilotAccounts.$inferSelect

/**
 * The pilot record of a resolved account. Every pilot-record write except
 * `create` requires one, and fails kindly here when the operator has not
 * created it yet.
 */
export async function requirePilotRecord(db: Db, account: OperatorAccount): Promise<PilotRecordRow> {
  const rows = await db.select().from(pilotAccounts).where(eq(pilotAccounts.accountId, account.id)).limit(1)
  const row = rows[0]
  if (!row) fail(`${account.email} has no pilot record yet — create it first with pilot-record.ts create`)
  return row
}
