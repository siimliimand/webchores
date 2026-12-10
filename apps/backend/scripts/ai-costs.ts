import { and, asc, eq, gte, lte } from 'drizzle-orm'
import { fail, forEachFlag, formatDateUtc, openDb, parseDateInput, tolerateBrokenPipe } from './pilot-cli-shared.js'
import { aiUsage, user, workflows, type AiUsagePurpose } from '../src/db/schema.js'
import type { Db } from '../src/db/client.js'

/**
 * The AI cost report (add-hosted-ai-drafting task 2.5): the "record AI cost
 * per workflow and per repair from the first day" rule's operator half. One
 * read-only command that sums the `ai_usage` ledger for a period and prints
 * cost per ACCOUNT, per WORKFLOW (named from the workflows table) and per
 * PURPOSE (draft vs repair) — the numbers the monthly cap is tuned from
 * (decision-log 016's revisit trigger) and the per-route cost line the
 * launch report reads (add-launch-metrics task 2.2).
 *
 * Read-only: no writes, no HTTP route, no auth surface. Run with the
 * production env over SSH (DATABASE_URL in /etc/bwa/bwa.env).
 *
 * Run (from apps/backend):
 *   pnpm ai:costs [--since <date|iso>] [--until <date|iso>]
 */

const USAGE = `Render the hosted-AI cost report (add-hosted-ai-drafting task 2.5).

Usage:
  ai-costs.ts [--since <date|iso>] [--until <date|iso>]

Flags:
  --since <date|iso>   Period start, inclusive (default: the month's first day, UTC).
  --until <date|iso>   Period end, inclusive (default: now). YYYY-MM-DD → that
                       day's UTC midnight; full ISO instants work.

Read-only. With no ledger rows in the period it prints exactly "no ai_usage rows in the period"
and exits 0. Quiet otherwise.

DATABASE_URL comes from the environment (production: /etc/bwa/bwa.env).`

interface Options {
  since: Date
  until: Date
}

function parseOptions(argv: string[]): Options {
  const options: Options = { since: defaultSince(), until: new Date() }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--since': options.since = parseDateInput('--since', value.trim()); break
      case '--until': options.until = parseDateInput('--until', value.trim()); break
      default: fail(`unknown flag ${flag}`, USAGE)
    }
  })
  if (options.until.getTime() < options.since.getTime()) fail('--until is before --since', USAGE)
  return options
}

/** Default window: the current month to date (the cap is monthly). */
function defaultSince(): Date {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
}

interface UsageRow {
  accountId: string
  email: string | null
  workflowId: string | null
  workflowName: string | null
  purpose: AiUsagePurpose
  inputTokens: number
  outputTokens: number
  costMicroUsd: number
  createdAt: Date
}

async function loadRows(db: Db, since: Date, until: Date): Promise<UsageRow[]> {
  const rows = await db
    .select({
      accountId: aiUsage.accountId,
      email: user.email,
      workflowId: aiUsage.workflowId,
      workflowName: workflows.name,
      purpose: aiUsage.purpose,
      inputTokens: aiUsage.inputTokens,
      outputTokens: aiUsage.outputTokens,
      costMicroUsd: aiUsage.costMicroUsd,
      createdAt: aiUsage.createdAt,
    })
    .from(aiUsage)
    .leftJoin(user, eq(user.id, aiUsage.accountId))
    .leftJoin(workflows, eq(workflows.id, aiUsage.workflowId))
    .where(and(gte(aiUsage.createdAt, since), lte(aiUsage.createdAt, until)))
    .orderBy(asc(aiUsage.createdAt))
  return rows.map((row) => ({
    ...row,
    purpose: row.purpose,
    inputTokens: row.inputTokens,
    outputTokens: row.outputTokens,
    costMicroUsd: row.costMicroUsd,
  }))
}

interface Totals {
  calls: number
  inputTokens: number
  outputTokens: number
  costMicroUsd: number
}

function emptyTotals(): Totals {
  return { calls: 0, inputTokens: 0, outputTokens: 0, costMicroUsd: 0 }
}

function addTotals(totals: Totals, row: UsageRow): void {
  totals.calls += 1
  totals.inputTokens += row.inputTokens
  totals.outputTokens += row.outputTokens
  totals.costMicroUsd += row.costMicroUsd
}

/** Micro-USD → "$1.2345" (five decimals: at 1 µ$/token a single draft is fractions of a cent). */
function micros(usd: number): string {
  return `$${(usd / 1_000_000).toFixed(5)}`
}

async function main(): Promise<void> {
  tolerateBrokenPipe()
  const options = parseOptions(process.argv.slice(2))
  const { db, pool } = openDb()
  try {
    const rows = await loadRows(db, options.since, options.until)
    if (rows.length === 0) {
      console.log('no ai_usage rows in the period')
      return
    }

    const grand = emptyTotals()
    const byAccount = new Map<string, { email: string | null; totals: Totals }>()
    const byWorkflow = new Map<string, { name: string | null; accountId: string; totals: Totals }>()
    const byPurpose = new Map<AiUsagePurpose, Totals>()
    for (const row of rows) {
      addTotals(grand, row)
      const account = byAccount.get(row.accountId) ?? { email: row.email, totals: emptyTotals() }
      addTotals(account.totals, row)
      byAccount.set(row.accountId, account)
      if (row.workflowId !== null) {
        const workflow = byWorkflow.get(row.workflowId) ?? { name: row.workflowName, accountId: row.accountId, totals: emptyTotals() }
        addTotals(workflow.totals, row)
        byWorkflow.set(row.workflowId, workflow)
      }
      const purpose = byPurpose.get(row.purpose) ?? emptyTotals()
      addTotals(purpose, row)
      byPurpose.set(row.purpose, purpose)
    }

    console.log(`# Hosted-AI cost report ${formatDateUtc(options.since)} → ${formatDateUtc(options.until)}`, '')
    console.log('## Total')
    console.log(
      `calls=${grand.calls} in=${grand.inputTokens}tk out=${grand.outputTokens}tk cost=${micros(grand.costMicroUsd)}`,
      '',
    )

    console.log('## Per account')
    console.log('| Account | Calls | In tokens | Out tokens | Cost |')
    console.log('| --- | --- | --- | --- | --- |')
    for (const [accountId, entry] of byAccount) {
      console.log(
        `| ${entry.email ?? accountId} | ${entry.totals.calls} | ${entry.totals.inputTokens} | ${entry.totals.outputTokens} | ${micros(entry.totals.costMicroUsd)} |`,
      )
    }
    console.log('')

    console.log('## Per workflow')
    console.log('| Workflow | Account | Calls | Cost |')
    console.log('| --- | --- | --- | --- |')
    for (const [workflowId, entry] of byWorkflow) {
      const email = byAccount.get(entry.accountId)?.email ?? entry.accountId
      console.log(
        `| ${entry.name ?? '(workflow deleted)'} (${workflowId}) | ${email} | ${entry.totals.calls} | ${micros(entry.totals.costMicroUsd)} |`,
      )
    }
    console.log('')

    console.log('## Per purpose')
    console.log('| Purpose | Calls | In tokens | Out tokens | Cost |')
    console.log('| --- | --- | --- | --- | --- |')
    for (const purpose of ['draft', 'repair'] as const) {
      const totals = byPurpose.get(purpose)
      if (totals === undefined) continue
      console.log(`| ${purpose} | ${totals.calls} | ${totals.inputTokens} | ${totals.outputTokens} | ${micros(totals.costMicroUsd)} |`)
    }
  } finally {
    await pool.end()
  }
}

// Expected failures exit through fail() above; anything unexpected still
// surfaces as one readable line, not a trace.
await main().catch((error: unknown) => {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
})
