import { Pool } from 'pg'
import { z } from 'zod'
import { eq, inArray } from 'drizzle-orm'
import { createDb, type Db } from '../src/db/client.js'
import {
  accountSettings,
  deviceWorkflowApprovals,
  devices,
  emailLog,
  expectedRuns,
  pairingCodes,
  runs,
  scheduleRegistrations,
  stepLogs,
  user,
  workflowVersions,
  workflows,
} from '../src/db/schema.js'
import { runAccountDeletion, DEFAULT_REVOKED_TOKEN_DAYS } from '../src/jobs/account-deletion.js'
import { createPaddleProvider, cancelAtProvider } from '../src/billing/index.js'
import { PgBoss } from 'pg-boss'

/**
 * Operator account-deletion script (add-account-data-rights task 1.7):
 * deletes ONE account — chosen by email — straight against the database named
 * by DATABASE_URL, running the SAME `runAccountDeletion` code path the
 * account-deletion job runs (requestedVia 'operator'), so the operator's
 * deletion is byte-for-byte the user's deletion: explicit FK order, revoked
 * device tokens, cancelled pending emails, one deletion_log receipt.
 *
 * SAFE BY DEFAULT:
 * - DRY RUN unless `--yes`: prints the per-table row counts that WOULD be
 *   deleted and touches nothing.
 * - `--email` is required; there is no default account.
 *
 * Run (from the repo root):
 *   pnpm --filter @bwa/backend exec tsx scripts/delete-account.ts --help
 */

interface Options {
  email: string
  yes: boolean
}

function usage(): string {
  return [
    'Delete one account and every row that belongs to it (add-account-data-rights task 1.7).',
    '',
    'Required:',
    '  --email <email>   The account to delete (resolved from the `user` table).',
    '',
    'Optional:',
    '  --yes             Execute. Without it: dry run (counts only, no writes).',
    '  --help            This text.',
    '',
    'Environment:',
    '  DATABASE_URL                 Postgres connection string (required).',
    '  REVOKED_DEVICE_TOKEN_DAYS    410 window for the deleted devices\' tokens (default 90).',
  ].join('\n')
}

function fail(message: string): never {
  console.error(`error: ${message}`)
  console.error(`\n${usage()}`)
  process.exit(1)
}

function parseArgs(argv: string[]): Options {
  const opts: Options = { email: '', yes: false }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const value = (next: string): string => {
      i += 1
      if (i >= argv.length) fail(`${flag} needs a value`)
      return next
    }
    switch (flag) {
      case '--email': opts.email = value(argv[i + 1] ?? '').trim().toLowerCase(); break
      case '--yes': opts.yes = true; break
      case '--help': console.log(usage()); process.exit(0); break
      default: fail(`unknown flag ${flag}`)
    }
  }
  if (opts.email === '') fail('--email is required (name the account explicitly — there is no default)')
  return opts
}

const revokedDaysSchema = z.coerce.number().int().positive().default(DEFAULT_REVOKED_TOKEN_DAYS)

/** Count the account's rows in every app table the deletion will touch. */
async function countAccountRows(db: Db, accountId: string): Promise<Record<string, number>> {
  const [userRow] = await db.select({ id: user.id }).from(user).where(eq(user.id, accountId)).limit(1)
  const deviceRows = await db.select({ id: devices.id }).from(devices).where(eq(devices.accountId, accountId))
  const deviceIds = deviceRows.map((row) => row.id)
  const workflowRows = await db.select({ id: workflows.id }).from(workflows).where(eq(workflows.accountId, accountId))
  const workflowIds = workflowRows.map((row) => row.id)
  const runRows =
    deviceIds.length > 0 ? await db.select({ id: runs.id }).from(runs).where(inArray(runs.deviceId, deviceIds)) : []
  const runIds = runRows.map((row) => row.id)

  const counts: Record<string, number> = {
    user: userRow ? 1 : 0,
    devices: deviceRows.length,
    workflows: workflowRows.length,
    workflow_versions:
      workflowIds.length > 0
        ? (await db.select({ id: workflowVersions.id }).from(workflowVersions).where(inArray(workflowVersions.workflowId, workflowIds))).length
        : 0,
    runs: runRows.length,
    step_logs:
      runIds.length > 0
        ? (await db.select({ id: stepLogs.id }).from(stepLogs).where(inArray(stepLogs.runId, runIds))).length
        : 0,
    expected_runs:
      deviceIds.length > 0
        ? (await db.select({ id: expectedRuns.id }).from(expectedRuns).where(inArray(expectedRuns.deviceId, deviceIds))).length
        : 0,
    schedule_registrations:
      deviceIds.length > 0
        ? (await db.select({ id: scheduleRegistrations.id }).from(scheduleRegistrations).where(inArray(scheduleRegistrations.deviceId, deviceIds))).length
        : 0,
    device_workflow_approvals:
      deviceIds.length > 0
        ? (await db.select({ deviceId: deviceWorkflowApprovals.deviceId }).from(deviceWorkflowApprovals).where(inArray(deviceWorkflowApprovals.deviceId, deviceIds))).length
        : 0,
    email_log: (await db.select({ id: emailLog.id }).from(emailLog).where(eq(emailLog.accountId, accountId))).length,
    account_settings: (
      await db.select({ accountId: accountSettings.accountId }).from(accountSettings).where(eq(accountSettings.accountId, accountId))
    ).length,
    pairing_codes: (await db.select({ id: pairingCodes.id }).from(pairingCodes).where(eq(pairingCodes.accountId, accountId))).length,
  }
  return counts
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))

  const databaseUrl = process.env.DATABASE_URL
  if (!databaseUrl || databaseUrl.length === 0) {
    fail('DATABASE_URL is not set — the script operates directly against the database')
  }
  const revokedTokenDays = revokedDaysSchema.parse(process.env.REVOKED_DEVICE_TOKEN_DAYS)

  const pool = new Pool({ connectionString: databaseUrl, max: 2 })
  const db = createDb(pool)
  try {
    const [userRow] = await db
      .select({ id: user.id, email: user.email, name: user.name, emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.email, opts.email))
      .limit(1)
    if (!userRow) fail(`no account found for email ${opts.email}`)

    console.log('account deletion — plan')
    console.log(`  account  : ${userRow.email} (${userRow.name})`)
    console.log(`  id       : ${userRow.id}`)
    console.log(`  verified : ${String(userRow.emailVerified)}`)
    console.log(`  database : ${redactUrl(databaseUrl)}`)

    const counts = await countAccountRows(db, userRow.id)
    console.log('  rows that the deletion removes (counts per table):')
    for (const [table, count] of Object.entries(counts)) {
      console.log(`    ${table.padEnd(26)} ${count}`)
    }
    console.log('  plus (cascaded with the user row): session, account (password hash),')
    console.log('  two_factor, verification; the account\'s pending pg-boss email jobs are')
    console.log('  cancelled and its device tokens answer 410 account-deleted for')
    console.log(`  ${revokedTokenDays} days.`)

    if (!opts.yes) {
      console.log('\nDRY RUN — nothing was written. Re-run with --yes to delete.')
      return
    }

    console.log('\ndeleting …')
    // The same code path the account-deletion job runs (requestedVia
    // 'operator'). pg-boss is started so pending emails are REALLY cancelled;
    // a database without the pgboss schema (dev) degrades to a logged skip.
    let boss: PgBoss | null = null
    try {
      boss = new PgBoss({ connectionString: databaseUrl })
      await boss.start()
    } catch (cause) {
      console.warn(`  note: pg-boss unavailable (${cause instanceof Error ? cause.message : String(cause)}) — pending emails are NOT cancelled`)
      boss = null
    }

    try {
      const result = await runAccountDeletion(
        {
          db,
          boss,
          log: (line) => console.log(`  ${line}`),
          // The operator path cancels at the provider too (add-billing design
          // decision 8 — every deletion path goes through the same seam). A
          // provider outage throws here, which fails the script BEFORE any
          // data is deleted; rerun it once the provider answers.
          cancelAtProvider: (accountId) =>
            cancelAtProvider(
              db,
              accountId,
              createPaddleProvider({
                apiKey: process.env.PADDLE_API_KEY ?? '',
                webhookSecret: process.env.PADDLE_WEBHOOK_SECRET ?? '',
              }),
            ),
        },
        { accountId: userRow.id, requestedVia: 'operator' },
        { revokedTokenDays },
      )
      if (!result.userFound) {
        console.log('account was already gone — nothing to do')
        return
      }
      console.log(`  device tokens revoked (410 window): ${result.revokedTokens}`)
      console.log(`  pending email jobs cancelled      : ${result.cancelledEmailJobs}`)
      console.log('  deletion_log receipt written (kind \'account\', requestedVia \'operator\').')
      console.log('\nDeleted.')
    } finally {
      if (boss) await boss.stop().catch(() => {})
    }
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
