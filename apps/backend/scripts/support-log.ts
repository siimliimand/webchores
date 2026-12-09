import { eq } from 'drizzle-orm'
import {
  DAY_MS,
  fail,
  formatDateUtc,
  forEachFlag,
  openDb,
  parseDateInput,
  parseInteger,
  resolveUserByEmail,
  tolerateBrokenPipe,
  todayUtc,
} from './pilot-cli-shared.js'
import { minutesToBlocks } from '../src/pilot/metrics.js'
import type { Db } from '../src/db/client.js'
import { supportLog, workflows, type SupportBucket } from '../src/db/schema.js'

/**
 * Pilot support-log CLI (add-pilot-instrumentation task 1.2): records the
 * operator's support time per pilot account and lists it, so the phase 2
 * gate report can compute support minutes per paying customer per month.
 *
 * WHY two buckets: the pricing gate reads ONLY the ongoing bucket (support
 * after approval and scheduling); setup time (onboarding, building, first
 * runs) is logged beside it so the number behind the gate stays honest
 * without being part of it.
 *
 * SAFETY — append-only: entries are single INSERTs, never updated; a wrong
 * entry is retracted by a new one (as everywhere in the pilot tables).
 * Minutes are rounded UP to half-hour blocks by `minutesToBlocks`
 * (src/pilot/metrics.ts): 40 min → 2 blocks, 10 min → 1 block — the blocks
 * are what the report sums.
 *
 * Emails are matched EXACTLY (case-sensitive) against the auth `user`
 * table. `--workflow` matches a substring (case-insensitive) of the
 * account's workflow clientId or name; zero matches fails listing the
 * account's workflows, more than one asks to be more specific.
 *
 * Run with the production env over SSH (DATABASE_URL in /etc/bwa/bwa.env) —
 * no HTTP route, no auth surface.
 *
 * Run (from the repo root or apps/backend):
 *   pnpm --filter @bwa/backend exec tsx scripts/support-log.ts <subcommand> [flags]
 */

const USAGE = `Log pilot support time (add-pilot-instrumentation task 1.2).

Usage:
  support-log.ts <subcommand> [flags]

Subcommands:
  add   --email <email> --bucket <setup|ongoing> --minutes <int> [--date <date>=today UTC]
        [--workflow <substring>] [--note <text>]
        Minutes are rounded UP to half-hour blocks (40 min → 2 blocks, min 1) —
        the blocks are stored and summed by the gate report. --bucket 'setup' is
        onboarding/building/first runs; 'ongoing' is everything after approval
        and scheduling (the pricing gate reads this bucket). --workflow matches
        a substring of the account's workflow clientId or name (case-
        insensitive); 0 matches fails listing them, >1 asks to be specific.
  list  --email <email> [--days <n>=14]
        The account's entries of the last N days, newest first, plus per-bucket
        totals (of the window) and the last entry date — the last entry date is
        OVERALL (all history), so an entry older than the window still shows
        (the weekly "support log up to date" check).

Dates accept YYYY-MM-DD (UTC midnight) or a full ISO instant; output dates are
YYYY-MM-DD (UTC). Emails match exactly (case-sensitive). Every write prints the
row it wrote (with the entry id).

Run:
  pnpm --filter @bwa/backend exec tsx scripts/support-log.ts <subcommand> [flags]
DATABASE_URL comes from the environment (production: /etc/bwa/bwa.env). --help
touches neither the environment nor the database.`

async function main(): Promise<void> {
  tolerateBrokenPipe()
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    console.log(USAGE)
    process.exit(0)
  }
  const subcommand = argv[0] ?? ''
  const rest = argv.slice(1)
  // Flags parse BEFORE the database opens: a typo must not even connect.
  switch (subcommand) {
    case 'add': return await withDb((db) => runAdd(db, parseAddFlags(rest)))
    case 'list': return await withDb((db) => runList(db, parseListFlags(rest)))
    default:
      fail(`unknown subcommand "${subcommand}" (add, list)`, USAGE)
  }
}

/** Open the database just for one command; the pool always closes. */
async function withDb(run: (db: Db) => Promise<void>): Promise<void> {
  const { db, pool } = openDb()
  try {
    await run(db)
  } finally {
    await pool.end()
  }
}

/* ------------------------------------------------------------------ */
/* Flag parsing                                                        */
/* ------------------------------------------------------------------ */

interface AddFlags {
  email: string
  bucketRaw: string
  minutesRaw: string
  dateRaw: string
  workflow: string
  note: string
}

function parseAddFlags(argv: string[]): AddFlags {
  const flags: AddFlags = { email: '', bucketRaw: '', minutesRaw: '', dateRaw: '', workflow: '', note: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      case '--bucket': flags.bucketRaw = value.trim(); break
      case '--minutes': flags.minutesRaw = value.trim(); break
      case '--date': flags.dateRaw = value.trim(); break
      case '--workflow': flags.workflow = value.trim(); break
      case '--note': flags.note = value; break
      default: fail(`unknown flag ${flag} for add`, USAGE)
    }
  })
  if (flags.email === '') fail('add needs --email <email>', USAGE)
  if (flags.bucketRaw === '') fail('add needs --bucket <setup|ongoing>', USAGE)
  if (flags.minutesRaw === '') fail('add needs --minutes <int>', USAGE)
  return flags
}

interface ListFlags {
  email: string
  daysRaw: string
}

function parseListFlags(argv: string[]): ListFlags {
  const flags: ListFlags = { email: '', daysRaw: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--email': flags.email = value.trim(); break
      case '--days': flags.daysRaw = value.trim(); break
      default: fail(`unknown flag ${flag} for list`, USAGE)
    }
  })
  if (flags.email === '') fail('list needs --email <email>', USAGE)
  return flags
}

/* ------------------------------------------------------------------ */
/* Subcommands                                                         */
/* ------------------------------------------------------------------ */

async function runAdd(db: Db, flags: AddFlags): Promise<void> {
  if (flags.bucketRaw !== 'setup' && flags.bucketRaw !== 'ongoing') {
    fail(`--bucket must be setup or ongoing, got "${flags.bucketRaw}"`, USAGE)
  }
  const bucket: SupportBucket = flags.bucketRaw
  const minutes = parseInteger('--minutes', flags.minutesRaw)
  if (minutes < 1) fail(`--minutes must be at least 1, got "${flags.minutesRaw}"`, USAGE)
  // Rounded UP to half-hour blocks, min 1 — the pinned spec scenario (40 → 2).
  const blocks = minutesToBlocks(minutes)
  const happenedAt = flags.dateRaw === '' ? todayUtc() : parseDateInput('--date', flags.dateRaw)

  const account = await resolveUserByEmail(db, flags.email)
  const workflowId = flags.workflow === '' ? null : await matchedWorkflowId(db, account, flags.workflow)

  const inserted = await db
    .insert(supportLog)
    .values({
      accountId: account.id,
      bucket,
      blocks,
      happenedAt,
      workflowId,
      note: flags.note === '' ? null : flags.note,
    })
    .returning()
  const row = inserted[0]
  if (!row) fail('insert returned no row (unexpected — please investigate)')

  console.log(
    `recorded: ${minutes} min → ${row.blocks} blocks (${row.blocks * 30} min) in bucket "${row.bucket}" ` +
      `for ${account.email} on ${formatDateUtc(row.happenedAt)} (entry id ${row.id})`,
  )
  if (workflowId !== null) {
    const workflow = await workflowName(db, workflowId)
    console.log(`  workflow: ${workflow ?? '(deleted workflow)'} (${workflowId})`)
  }
  if (row.note !== null) console.log(`  note: ${row.note}`)
}

interface EntryRow {
  id: string
  bucket: SupportBucket
  blocks: number
  happenedAt: Date
  note: string | null
  workflowName: string | null
}

async function runList(db: Db, flags: ListFlags): Promise<void> {
  const days = flags.daysRaw === '' ? 14 : parseInteger('--days', flags.daysRaw)
  if (days < 1) fail(`--days must be at least 1, got "${flags.daysRaw}"`, USAGE)
  const account = await resolveUserByEmail(db, flags.email)

  const rows: EntryRow[] = (
    await db
      .select({
        id: supportLog.id,
        bucket: supportLog.bucket,
        blocks: supportLog.blocks,
        happenedAt: supportLog.happenedAt,
        note: supportLog.note,
        workflowName: workflows.name,
      })
      .from(supportLog)
      .leftJoin(workflows, eq(supportLog.workflowId, workflows.id))
      .where(eq(supportLog.accountId, account.id))
      .orderBy(supportLog.happenedAt, supportLog.recordedAt)
  ).reverse()

  const since = Date.now() - days * DAY_MS
  const windowed = rows.filter((row) => row.happenedAt.getTime() >= since)

  console.log(`support entries for ${account.email} — last ${days} days (${windowed.length}):`)
  for (const row of windowed) {
    console.log(
      `  ${row.id}  ${formatDateUtc(row.happenedAt)}  ${row.bucket.padEnd(7)}  ` +
        `${row.blocks} blocks (${row.blocks * 30} min)  workflow: ${row.workflowName ?? '—'}  note: ${row.note ?? '—'}`,
    )
  }
  let setupMinutes = 0
  let ongoingMinutes = 0
  for (const row of windowed) {
    if (row.bucket === 'setup') setupMinutes += row.blocks * 30
    else ongoingMinutes += row.blocks * 30
  }
  console.log(`totals (window): setup ${setupMinutes} min · ongoing ${ongoingMinutes} min`)
  const last = rows[0]
  console.log(`last entry: ${last ? formatDateUtc(last.happenedAt) : 'none'}`)
}

/* ------------------------------------------------------------------ */
/* Workflow matching (--workflow substring)                            */
/* ------------------------------------------------------------------ */

/** The one workflow whose clientId or name contains the substring (case-insensitive); fails kindly on 0 or >1 matches. */
async function matchedWorkflowId(db: Db, account: { id: string; email: string }, substring: string): Promise<string> {
  const accountWorkflows = await db.select().from(workflows).where(eq(workflows.accountId, account.id))
  const needle = substring.toLowerCase()
  const matches = accountWorkflows.filter(
    (workflow) => workflow.name.toLowerCase().includes(needle) || workflow.clientId.toLowerCase().includes(needle),
  )
  const listing =
    accountWorkflows.length === 0
      ? `the account has no workflows`
      : `workflows of ${account.email}: ${accountWorkflows.map((workflow) => `${workflow.name} (${workflow.clientId})`).join(', ')}`
  if (matches.length === 0) fail(`--workflow "${substring}" matches none — ${listing}`)
  if (matches.length > 1) {
    fail(
      `--workflow "${substring}" matches ${matches.length} workflows — be more specific: ` +
        `${matches.map((workflow) => `${workflow.name} (${workflow.clientId})`).join(', ')}`,
    )
  }
  const workflow = matches[0]
  if (!workflow) fail('--workflow matched nothing (unexpected — please investigate)')
  return workflow.id
}

async function workflowName(db: Db, workflowId: string): Promise<string | null> {
  const rows = await db.select({ name: workflows.name }).from(workflows).where(eq(workflows.id, workflowId)).limit(1)
  return rows[0]?.name ?? null
}

// Expected failures exit through fail() above; anything unexpected (a
// database error, a bug) still surfaces as one readable line, not a trace.
await main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
