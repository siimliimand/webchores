import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { and, gte, inArray, lte } from 'drizzle-orm'
import {
  fail,
  formatDateUtc,
  forEachFlag,
  openDb,
  parseDateInput,
  tolerateBrokenPipe,
} from './pilot-cli-shared.js'
import type { Db } from '../src/db/client.js'
import {
  aiUsage,
  billingEvents,
  deviceWorkflowApprovals,
  devices,
  expectedRuns,
  pilotAccounts,
  runs,
  supportLog,
  user,
  workflowVersions,
  workflows,
  parseVersionProvenance,
  type SubscriptionStatus,
} from '../src/db/schema.js'
import { BLIND_SPOT_SENTENCE, buildLaunchReport, type LaunchReportModel, type TokensMetrics } from '../src/pilot/launch-report.js'
import { DEFAULT_LAUNCH_DATE } from '../src/pilot/launch-metrics.js'
import type { LaunchInput, LaunchVersionInput } from '../src/pilot/launch-types.js'
import type { ShareVerdict } from '../src/pilot/metrics.js'

/**
 * Launch report CLI (add-launch-metrics tasks 2.1–2.3): one command that
 * renders the phase 3 gate numbers per drafting route and the free-plan
 * check (decision 015) — Markdown for humans (shape mirrored EXACTLY by
 * docs/pilot/launch-report-template.md) or one flat CSV table for the
 * ledger, like gate-report.
 *
 * ALL DEFINITIONS live in src/pilot (launch-metrics.ts, pinned by fixture
 * tests in tests/launch-report.test.ts; launch-report.ts builds the model).
 * This script only loads rows, maps them into `LaunchInput` and renders —
 * no gate math here, so a report can never quietly disagree with the tests.
 *
 * Loading semantics:
 * - Populations (design decision 2, decision 015): `periodAccounts` = auth
 *   `user` rows created in [--since, --end]; `postLaunchAccounts` = rows
 *   created after the launch date (≤ end). Pilot accounts (`pilot_accounts`
 *   membership — the pilot marker; decision 015 marks reviewer/soak
 *   accounts pilot) are excluded from BOTH, and from every number below.
 * - The workflow document's `kind` (fetch vs watch — the gate's subject is
 *   fetch) is read per version from the stored jsonb, unwrapping the backup
 *   envelope `{ doc, testCases }` exactly like email/attachments.ts does
 *   (a workflow document itself never has a top-level `doc` field, so the
 *   unwrap is unambiguous); malformed/missing → null.
 * - `billing_events.statusFromPayload` is read defensively off the raw
 *   payload's `data.status` (the same raw-payload read apply-event.ts does
 *   for the customer id): anything that is not one of the five provider
 *   statuses parses to null.
 * - The cost line reads `ai_usage` (add-hosted-ai-drafting). On a database
 *   from before that change the table does not exist (PG 42P01): the query
 *   is caught, `aiUsageAvailable` goes false, and the line renders exactly
 *   "not measured" — the template's wording — instead of guessing zeros.
 *
 * Read-only: no writes, no HTTP route, no auth surface. Run with the
 * production env over SSH (DATABASE_URL in /etc/bwa/bwa.env).
 *
 * Run (from the repo root or apps/backend):
 *   pnpm --filter @bwa/backend exec tsx scripts/launch-report.ts --since <YYYY-MM-DD> [--format <markdown|csv>] [--end <date|iso>] [--launch <date>] [--out <path>]
 */

const USAGE = `Render the launch report (add-launch-metrics tasks 2.1-2.3).

Usage:
  launch-report.ts --since <date|iso> [--format <markdown|csv>] [--end <date|iso>] [--launch <date>] [--out <path>]

Flags:
  --since <date|iso>       REQUIRED. The phase 3 period start ("new accounts
                           since"); YYYY-MM-DD → that day's UTC midnight,
                           full ISO instants work.
  --end <date|iso>         Report end anchoring every window (default: now).
  --launch <date>          The launch date the free-plan check measures from
                           (default: ${DEFAULT_LAUNCH_DATE}). Decision 015
                           fixes it as a TARGET, not a commitment — it moves
                           with the actual public launch; pass the real date
                           if launch slips.
  --format <markdown|csv>  Output format (default markdown). Markdown mirrors
                           docs/pilot/launch-report-template.md; CSV is ONE
                           flat table with the header line
                           section,item,metric,value,raw,threshold,verdict.
  --out <path>             Write the report to a file (utf8) instead of stdout.

Read-only. With no accounts in the period it prints exactly "no accounts in
the period yet" and exits 0 (both formats). Quiet otherwise — Markdown/CSV
only.

Run:
  pnpm --filter @bwa/backend exec tsx scripts/launch-report.ts --since <YYYY-MM-DD> [--format <markdown|csv>] [--end <date|iso>] [--launch <date>] [--out <path>]
DATABASE_URL comes from the environment (production: /etc/bwa/bwa.env). --help
touches neither the environment nor the database.`

/* ------------------------------------------------------------------ */
/* Flags                                                               */
/* ------------------------------------------------------------------ */

interface Options {
  /** null = not given → fail (the phase 3 period start is required). */
  since: Date | null
  /** null = default (now). */
  end: Date | null
  /** null = decision 015 target (DEFAULT_LAUNCH_DATE). */
  launch: Date | null
  format: 'markdown' | 'csv'
  out: string
}

function parseOptions(argv: string[]): Options {
  const options: Options = { since: null, end: null, launch: null, format: 'markdown', out: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--since': options.since = parseDateInput('--since', value.trim()); break
      case '--end': options.end = parseDateInput('--end', value.trim()); break
      case '--launch': options.launch = parseDateInput('--launch', value.trim()); break
      case '--format':
        if (value !== 'markdown' && value !== 'csv') fail(`--format must be markdown or csv, got "${value}"`, USAGE)
        options.format = value
        break
      case '--out': options.out = value.trim(); break
      default: fail(`unknown flag ${flag}`, USAGE)
    }
  })
  if (options.since === null) {
    fail('--since is required (the phase 3 period start: YYYY-MM-DD or a full ISO instant)', USAGE)
  }
  return options
}

async function main(): Promise<void> {
  tolerateBrokenPipe()
  const options = parseOptions(process.argv.slice(2))
  const { db, pool } = openDb()
  try {
    const input = await loadLaunchInput(db, {
      since: options.since as Date,
      end: options.end ?? new Date(),
      launch: options.launch ?? new Date(`${DEFAULT_LAUNCH_DATE}T00:00:00.000Z`),
    })
    if (input.periodAccounts.length === 0) {
      console.log('no accounts in the period yet')
      return
    }
    const model = buildLaunchReport(input)
    const text = options.format === 'csv' ? renderCsv(model) : renderMarkdown(model)
    if (options.out === '') process.stdout.write(text)
    else await writeFile(options.out, text, 'utf8')
  } finally {
    await pool.end()
  }
}

/* ------------------------------------------------------------------ */
/* Loading: tables → LaunchInput                                       */
/* ------------------------------------------------------------------ */

export interface LaunchLoadOptions {
  since: Date
  end: Date
  launch: Date
}

/**
 * Exported for the fixture tests (like gate-report's renderers): the tests
 * seed the dev database, call this, and pin the model + rendering. Importing
 * this module does NOT run the script — see the direct-run guard at the
 * bottom.
 */
export async function loadLaunchInput(db: Db, opts: LaunchLoadOptions): Promise<LaunchInput> {
  // The pilot marker (decision 015): pilot_accounts membership — reviewer
  // and soak accounts carry a row there and are excluded from EVERY number.
  const pilotRows = await db.select({ accountId: pilotAccounts.accountId }).from(pilotAccounts)
  const pilotIds = new Set(pilotRows.map((row) => row.accountId))

  const periodRows = await db
    .select({ id: user.id, email: user.email, createdAt: user.createdAt })
    .from(user)
    .where(and(gte(user.createdAt, opts.since), lte(user.createdAt, opts.end)))
  // "Post-launch" = created strictly AFTER the launch date (decision 015);
  // the +1 ms keeps an account born at the exact launch instant out.
  const postLaunchRows = await db
    .select({ id: user.id, email: user.email, createdAt: user.createdAt })
    .from(user)
    .where(and(gte(user.createdAt, new Date(opts.launch.getTime() + 1)), lte(user.createdAt, opts.end)))
  const periodAccounts = periodRows.filter((row) => !pilotIds.has(row.id))
  const postLaunchAccounts = postLaunchRows.filter((row) => !pilotIds.has(row.id))

  const unionIds = [...new Set([...periodAccounts, ...postLaunchAccounts].map((row) => row.id))]

  // Support entries, heartbeat instants and billing events ride the union
  // (both sections read them, each scoped to its own accounts downstream).
  const supportRows = unionIds.length
    ? await db.select().from(supportLog).where(inArray(supportLog.accountId, unionIds))
    : []
  const deviceRows = unionIds.length
    ? await db
        .select({ accountId: devices.accountId, lastSeenAt: devices.lastSeenAt })
        .from(devices)
        .where(inArray(devices.accountId, unionIds))
    : []
  const billingRows = unionIds.length
    ? await db
        .select({ accountId: billingEvents.accountId, type: billingEvents.type, occurredAt: billingEvents.occurredAt, payload: billingEvents.payload })
        .from(billingEvents)
        .where(inArray(billingEvents.accountId, unionIds))
    : []

  // Workflow-level rows serve the phase 3 evaluation (period accounts) and
  // the free-plan route share (post-launch accounts) — the union covers both.
  const workflowRows = unionIds.length
    ? await db.select().from(workflows).where(inArray(workflows.accountId, unionIds))
    : []
  const workflowIds = workflowRows.map((row) => row.id)
  const versionRows = workflowIds.length
    ? await db
        .select({
          workflowId: workflowVersions.workflowId,
          version: workflowVersions.version,
          importedAt: workflowVersions.importedAt,
          provenance: workflowVersions.provenance,
          doc: workflowVersions.doc,
        })
        .from(workflowVersions)
        .where(inArray(workflowVersions.workflowId, workflowIds))
    : []
  const approvalRows = workflowIds.length
    ? await db
        .select({ workflowId: deviceWorkflowApprovals.workflowId, version: deviceWorkflowApprovals.version, approvedAt: deviceWorkflowApprovals.approvedAt })
        .from(deviceWorkflowApprovals)
        .where(inArray(deviceWorkflowApprovals.workflowId, workflowIds))
    : []
  const runRows = workflowIds.length
    ? await db
        .select({ workflowId: runs.workflowId, status: runs.status, startedAt: runs.startedAt, triggerKind: runs.triggerKind })
        .from(runs)
        .where(inArray(runs.workflowId, workflowIds))
    : []
  const expectedRunRows = workflowIds.length
    ? await db
        .select({ workflowId: expectedRuns.workflowId, dueTime: expectedRuns.dueTime, withdrawnAt: expectedRuns.withdrawnAt })
        .from(expectedRuns)
        .where(inArray(expectedRuns.workflowId, workflowIds))
    : []

  // Cost ledger (task 2.3): scoped to the PERIOD accounts — the cost lines
  // sum over the report's working hosted-route workflows, which are period
  // workflows. A database from before add-hosted-ai-drafting has no
  // ai_usage table: report "not measured" instead of failing (PG 42P01).
  const periodOnlyIds = periodAccounts.map((row) => row.id)
  let aiUsageRows: LaunchInput['aiUsage'] = []
  let aiUsageAvailable = true
  if (periodOnlyIds.length > 0) {
    try {
      const rows = await db
        .select({
          accountId: aiUsage.accountId,
          workflowId: aiUsage.workflowId,
          purpose: aiUsage.purpose,
          costMicroUsd: aiUsage.costMicroUsd,
          inputTokens: aiUsage.inputTokens,
          outputTokens: aiUsage.outputTokens,
          settledAt: aiUsage.settledAt,
        })
        .from(aiUsage)
        .where(inArray(aiUsage.accountId, periodOnlyIds))
      aiUsageRows = rows
    } catch (error) {
      if (!isMissingRelation(error)) throw error
      aiUsageAvailable = false
    }
  }

  return {
    since: opts.since,
    end: opts.end,
    launch: opts.launch,
    periodAccounts: periodAccounts.map((row) => ({ accountId: row.id, email: row.email, createdAt: row.createdAt })),
    postLaunchAccounts: postLaunchAccounts.map((row) => ({ accountId: row.id, email: row.email, createdAt: row.createdAt })),
    workflows: workflowRows.map((row) => ({ workflowId: row.id, accountId: row.accountId, name: row.name })),
    versions: versionRows.map((row) => ({
      workflowId: row.workflowId,
      version: row.version,
      importedAt: row.importedAt,
      provenance: parseVersionProvenance(row.provenance),
      kind: documentKind(row.doc),
    })),
    approvals: approvalRows,
    runs: runRows,
    expectedRuns: expectedRunRows,
    supportEntries: supportRows.map((row) => ({
      accountId: row.accountId,
      bucket: row.bucket,
      blocks: row.blocks,
      happenedAt: row.happenedAt,
    })),
    devices: deviceRows,
    billingEvents: billingRows
      .filter((row): row is typeof row & { accountId: string } => row.accountId !== null)
      .map((row) => ({
        accountId: row.accountId,
        type: row.type,
        occurredAt: row.occurredAt,
        statusFromPayload: statusFromPayload(row.payload),
      })),
    aiUsage: aiUsageRows,
    aiUsageAvailable,
  }
}

/**
 * The version document's `kind` (fetch vs watch), read through the stored
 * jsonb: sync/backup.ts stores the ENVELOPE `{ doc, testCases, … }` with the
 * document verbatim inside, and a workflow document itself never has a
 * top-level `doc` field — the same unwrap email/attachments.ts applies.
 * Malformed/missing → null (never guessed).
 */
function documentKind(columnValue: unknown): LaunchVersionInput['kind'] {
  if (typeof columnValue !== 'object' || columnValue === null) return null
  const inner = (columnValue as { doc?: unknown }).doc
  const doc = typeof inner === 'object' && inner !== null ? inner : columnValue
  if (typeof doc !== 'object' || doc === null) return null
  const kind = (doc as { kind?: unknown }).kind
  return kind === 'fetch' || kind === 'watch' ? kind : null
}

const SUBSCRIPTION_STATUSES: readonly SubscriptionStatus[] = ['active', 'trialing', 'past_due', 'canceled', 'paused']

/** `data.status` off the raw webhook payload, when it is one of the five provider statuses; else null. */
function statusFromPayload(payload: unknown): SubscriptionStatus | null {
  if (typeof payload !== 'object' || payload === null) return null
  const data = (payload as { data?: unknown }).data
  if (typeof data !== 'object' || data === null) return null
  const status = (data as { status?: unknown }).status
  return SUBSCRIPTION_STATUSES.includes(status as SubscriptionStatus) ? (status as SubscriptionStatus) : null
}

/** True for PG's undefined_table error (42P01), following the cause chain like apply-event's unique-violation check. */
function isMissingRelation(error: unknown): boolean {
  let current: unknown = error
  for (let depth = 0; current !== null && current !== undefined && depth < 5; depth += 1) {
    if (typeof current === 'object' && 'code' in current && (current as { code?: unknown }).code === '42P01') return true
    current = typeof current === 'object' ? (current as { cause?: unknown }).cause : null
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Markdown renderer                                                   */
/* ------------------------------------------------------------------ */

/**
 * Exported for the fixture tests (like gate-report's renderers): the
 * rendering is pure over the model, so the tests assert the Markdown shape
 * (docs/pilot/launch-report-template.md is the spec of the output shape)
 * without a database.
 */
export function renderMarkdown(model: LaunchReportModel): string {
  const lines: string[] = []

  lines.push('# Launch report — phase 3 gate and free-plan check', '')
  lines.push(
    `Report end: ${formatDateUtc(model.reportEnd)}. New accounts since (` +
      '`--since`' +
      `): ${formatDateUtc(model.since)} — ${model.totalNewAccounts} in the period. ` +
      `Launch date: ${formatDateUtc(model.launch)} (decision 015 target: ${formatDateUtc(model.launch)} — a target, not a commitment; ` +
      'it moves with the actual public launch). Pilot accounts: excluded from every number below.',
    '',
  )

  // Phase 3 gate — raw counts beside every share (small-numbers rule).
  lines.push('## Phase 3 gate — per drafting route', '')
  lines.push('| Route | New accounts | Working without help | Share | Threshold | Verdict |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const route of model.phase3.routes) {
    const label = route.gateRoute ? 'hosted (gate route)' : route.route
    lines.push(
      `| ${label} | ${route.newAccounts} | ${route.workingWithoutHelp} | ${sharePercent(route.share)} | ` +
        `${route.gateRoute ? '≥ 7 of 10' : '—'} | ${route.gateRoute ? verdictMarkdown(route.verdict) : '— (own rate)'} |`,
    )
  }
  lines.push(
    `| Total | ${model.phase3.total.newAccounts} | ${model.phase3.total.workingWithoutHelp} | ${sharePercent(model.phase3.total.share)} | — | — |`,
  )
  lines.push('')

  // Pending — monthly workflows first due after the 14-day window.
  lines.push('## Pending — monthly workflows first due after the 14-day window', '')
  if (model.pending.length === 0) {
    lines.push('No pending monthly workflows.', '')
  } else {
    lines.push('| Account | Route | Workflow | Approved | First due |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const row of model.pending) {
      lines.push(
        `| ${row.email} | ${row.route} | ${row.workflowName} | ${formatDateUtc(row.approvedAt)} | ${formatDateUtc(row.firstDue)} |`,
      )
    }
    lines.push('')
  }

  // Accounts — auditable by name in the meeting (design Risks: small numbers).
  lines.push('## Accounts', '')
  lines.push('| Account | Created | Route | Working | Without help | Status |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const row of model.accounts) {
    lines.push(
      `| ${row.email} | ${formatDateUtc(row.createdAt)} | ${row.route ?? '—'} | ${row.working ? 'yes' : 'no'} | ` +
        `${row.withoutHelp === null ? '—' : row.withoutHelp ? 'yes' : 'no'} | ${row.status} |`,
    )
  }
  lines.push('')

  // Free-plan check — ever on a paid subscription (decision 015).
  lines.push('## Free-plan check — ever on a paid subscription', '')
  lines.push('Evaluated three months after the launch date (decision 015).', '')
  lines.push('| Metric | Share | Raw | Threshold | Verdict |')
  lines.push('| --- | --- | --- | --- | --- |')
  lines.push(
    `| Active post-launch accounts ever on a paid subscription | ${sharePercent(model.freePlan.share)} | ` +
      `${model.freePlan.everPaid}/${model.freePlan.activePostLaunch} | ≥ 2% | ${verdictMarkdown(model.freePlan.verdict)} |`,
  )
  lines.push('')

  // Free accounts by AI route of their latest drafted version.
  lines.push('## Free accounts by AI route of their latest drafted version', '')
  lines.push('| Route | Free accounts | Share |')
  lines.push('| --- | --- | --- |')
  for (const row of model.freeRoutes) {
    lines.push(`| ${row.route === 'no-ai' ? 'no AI-drafted version' : row.route} | ${row.count} | ${sharePercent(row.share)} |`)
  }
  lines.push('')

  // Support minutes — plan AT THE ENTRY (design decision 6).
  lines.push('## Support minutes — free versus paid accounts', '')
  lines.push('| Plan at the entry | Minutes | Entries |')
  lines.push('| --- | --- | --- |')
  for (const row of model.supportByPlan) {
    lines.push(`| ${row.plan} | ${row.minutes} | ${row.entries} |`)
  }
  lines.push('')

  // Cost line (task 2.3).
  lines.push('## Cost line', '')
  lines.push('| Line | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Route A (hosted) AI cost per working workflow | ${costCell(model.cost.measured, model.cost.perWorkingWorkflowMicroUsd)} |`)
  lines.push(`| Route A (hosted) AI cost per repair | ${costCell(model.cost.measured, model.cost.perRepairMicroUsd)} |`)
  lines.push('')

  // Tokens per built workflow (add-guided-builder task 6.1, design
  // decision 10): median and 90th percentile of the per-workflow token
  // totals across built workflows — the owner's "does step-by-step cost
  // too much" number. Raw totals ride the CSV (and the count row here).
  lines.push('## Tokens per built workflow', '')
  lines.push('| Line | Value |')
  lines.push('| --- | --- |')
  lines.push(`| Guided-built workflows (a settled build-step call each) | ${tokenCountCell(model.tokens)} |`)
  lines.push(`| Input tokens per built workflow — median | ${tokenCell(model.tokens.measured, model.tokens.medianInputTokens)} |`)
  lines.push(`| Input tokens per built workflow — 90th percentile | ${tokenCell(model.tokens.measured, model.tokens.p90InputTokens)} |`)
  lines.push(`| Output tokens per built workflow — median | ${tokenCell(model.tokens.measured, model.tokens.medianOutputTokens)} |`)
  lines.push(`| Output tokens per built workflow — 90th percentile | ${tokenCell(model.tokens.measured, model.tokens.p90OutputTokens)} |`)
  lines.push('')

  // The report's stated blind spot — printed, never hidden (proposal: report honesty).
  lines.push('## Blind spot', '')
  lines.push(BLIND_SPOT_SENTENCE, '')
  return lines.join('\n') + '\n'
}

function sharePercent(share: number | null): string {
  return share === null ? '—' : `${(share * 100).toFixed(1)}%`
}

/** The verdict cell: undecided renders bold with its reason; no denominator → no data. */
function verdictMarkdown(verdict: ShareVerdict | null): string {
  if (verdict === null) return 'no data'
  return verdict === 'undecided' ? '**undecided (within one account)**' : verdict
}

/** Cost values: micro-USD → dollars (ai_usage's unit is micro-USD per row). */
function costCell(measured: boolean, microUsd: number | null): string {
  if (!measured) return 'not measured'
  if (microUsd === null) return '—'
  return `$${(microUsd / 1_000_000).toFixed(4)}`
}

/** The built-workflow count: 'not measured' without the ledger, else the number (0 is an honest count). */
function tokenCountCell(tokens: TokensMetrics): string {
  return tokens.measured ? String(tokens.builtWorkflows) : 'not measured'
}

/** A token percentile: 'not measured' without the ledger, 'no data' with no built workflows, else the whole number (an even-count median may end .5 — kept, not rounded away). */
function tokenCell(measured: boolean, tokens: number | null): string {
  if (!measured) return 'not measured'
  if (tokens === null) return 'no data'
  return String(tokens)
}

/* ------------------------------------------------------------------ */
/* CSV renderer: one flat table for the ledger                         */
/* ------------------------------------------------------------------ */

const CSV_HEADER = 'section,item,metric,value,raw,threshold,verdict'

export function renderCsv(model: LaunchReportModel): string {
  const lines: string[] = [CSV_HEADER]

  for (const route of model.phase3.routes) {
    lines.push(
      csvLine([
        'phase3',
        route.route,
        'new-accounts',
        String(route.newAccounts),
        String(route.newAccounts),
        '',
        route.gateRoute ? '' : 'own-rate',
      ]),
    )
    lines.push(
      csvLine([
        'phase3',
        route.route,
        'working-without-help',
        fraction4(route.share),
        `${route.workingWithoutHelp}/${route.decided}`,
        route.gateRoute ? '>=0.7' : '',
        route.gateRoute ? csvVerdict(route.verdict) : 'own-rate',
      ]),
    )
  }
  lines.push(
    csvLine([
      'phase3',
      'total',
      'working-without-help',
      fraction4(model.phase3.total.share),
      `${model.phase3.total.workingWithoutHelp}/${model.phase3.total.decided}`,
      '>=0.7',
      csvVerdict(model.phase3.total.verdict),
    ]),
  )

  for (const row of model.pending) {
    lines.push(csvLine(['pending', row.email, `${row.route}:${row.workflowName}`, formatDateUtc(row.approvedAt), formatDateUtc(row.firstDue), '', '']))
  }

  for (const row of model.accounts) {
    const raw = `route=${row.route ?? 'none'};working=${row.working ? 'yes' : 'no'};help=${
      row.withoutHelp === null ? 'n/a' : row.withoutHelp ? 'yes' : 'no'
    }`
    lines.push(csvLine(['account', row.email, 'status', row.status, raw, formatDateUtc(row.createdAt), '']))
  }

  lines.push(
    csvLine([
      'free-plan',
      'ever-paid',
      'share',
      fraction4(model.freePlan.share),
      `${model.freePlan.everPaid}/${model.freePlan.activePostLaunch}`,
      '>=0.02',
      csvVerdict(model.freePlan.verdict),
    ]),
  )
  for (const row of model.freeRoutes) {
    lines.push(
      csvLine([
        'free-plan-routes',
        row.route,
        'free-accounts',
        String(row.count),
        `${row.count}/${model.freePlan.activePostLaunch - model.freePlan.everPaid}`,
        '',
        '',
      ]),
    )
  }
  for (const row of model.supportByPlan) {
    lines.push(csvLine(['support-plan', row.plan, 'minutes', String(row.minutes), `${row.entries} entries`, '', '']))
  }
  lines.push(
    csvLine([
      'cost',
      'hosted',
      'ai-cost-per-working-workflow',
      model.cost.measured ? microOrEmpty(model.cost.perWorkingWorkflowMicroUsd) : 'not-measured',
      model.cost.measured ? `${model.cost.draftMicroUsd}microUSD/${model.cost.workingWorkflows} workflows` : '',
      '',
      '',
    ]),
  )
  lines.push(
    csvLine([
      'cost',
      'hosted',
      'ai-cost-per-repair',
      model.cost.measured ? microOrEmpty(model.cost.perRepairMicroUsd) : 'not-measured',
      model.cost.measured ? `${model.cost.repairMicroUsd}microUSD/${model.cost.repairs} repairs` : '',
      '',
      '',
    ]),
  )
  // Tokens per built workflow (task 6.1): value = the median/p90 of the
  // per-workflow totals, raw = the Σ over those workflows (same value/raw
  // split as the cost rows). No built workflows → empty value, honest count.
  const tokensValue = (tokens: number | null): string =>
    model.tokens.measured ? (tokens === null ? '' : String(tokens)) : 'not-measured'
  const tokensRaw = (kind: 'input' | 'output'): string => {
    if (!model.tokens.measured) return ''
    const total = kind === 'input' ? model.tokens.totalInputTokens : model.tokens.totalOutputTokens
    return `${total}${kind}/${model.tokens.builtWorkflows} workflows`
  }
  lines.push(
    csvLine([
      'tokens',
      'built-workflows',
      'workflows',
      model.tokens.measured ? String(model.tokens.builtWorkflows) : 'not-measured',
      model.tokens.measured
        ? `${model.tokens.totalInputTokens}input/${model.tokens.totalOutputTokens}output`
        : '',
      '',
      '',
    ]),
  )
  lines.push(csvLine(['tokens', 'built-workflows', 'median-input-tokens', tokensValue(model.tokens.medianInputTokens), tokensRaw('input'), '', '']))
  lines.push(csvLine(['tokens', 'built-workflows', 'p90-input-tokens', tokensValue(model.tokens.p90InputTokens), tokensRaw('input'), '', '']))
  lines.push(csvLine(['tokens', 'built-workflows', 'median-output-tokens', tokensValue(model.tokens.medianOutputTokens), tokensRaw('output'), '', '']))
  lines.push(csvLine(['tokens', 'built-workflows', 'p90-output-tokens', tokensValue(model.tokens.p90OutputTokens), tokensRaw('output'), '', '']))
  lines.push(csvLine(['blind-spot', 'unpaired-devices', 'not-counted', 'true', '', '', '']))

  return lines.join('\n') + '\n'
}

/** CSV escaping: wrap in double quotes when the field carries a comma, quote, newline — or a semicolon, because the account status fields append `;…` segments and stay quoted (embedded quotes double). */
function csvField(value: string): string {
  return /[",\n\r;]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}

function csvLine(fields: string[]): string {
  return fields.map(csvField).join(',')
}

function csvVerdict(verdict: ShareVerdict | null): string {
  return verdict === null ? 'no-data' : verdict
}

function fraction4(share: number | null): string {
  return share === null ? '' : share.toFixed(4)
}

function microOrEmpty(microUsd: number | null): string {
  return microUsd === null ? '' : microUsd.toFixed(4)
}

// Expected failures exit through fail() above; anything unexpected (a
// database error, a bug) still surfaces as one readable line, not a trace.
// The guard keeps the script from running on IMPORT: the fixture tests
// (add-launch-metrics tasks 2.1–2.3) import loadLaunchInput and the
// renderers from this module and must not open the database — only a direct
// `tsx scripts/launch-report.ts` invocation executes main().
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
