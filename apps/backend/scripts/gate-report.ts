import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { and, eq, inArray } from 'drizzle-orm'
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
  deviceWorkflowApprovals,
  emailLog,
  expectedRuns,
  pilotAccounts,
  pilotPayments,
  runs,
  scheduleRegistrations,
  supportLog,
  user,
  workflowVersions,
  workflows,
  parseVersionProvenance,
  type RunStatus,
  type VersionProvenanceJson,
} from '../src/db/schema.js'
import { buildReport, type ReportModel } from '../src/pilot/report.js'
import type { GroupKey, ReportInput } from '../src/pilot/types.js'
import type { RepairVersion, ShareVerdict } from '../src/pilot/metrics.js'

/**
 * Phase 2 gate report CLI (add-pilot-instrumentation task 2.3): one command
 * that reads every pilot record plus the supporting tables and renders the
 * gate numbers the implementation plan fixed — Markdown for humans (shape
 * mirrored by docs/pilot/gate-report-template.md) or one flat CSV table for
 * the ledger. Totals and per price group ($15 / $39 / Total), raw counts
 * beside every share, and the last support entry date per account.
 *
 * The repairs split (add-launch-metrics task 2.4): the Repairs table keeps
 * the total authoritative and adds self-applied / approved columns — the
 * split reads workflow_versions.provenance (source 'repair' with/without
 * autoApplied); counted repair versions with unknown provenance are LISTED
 * (workflow + version), never guessed. The repair definition itself is
 * untouched.
 *
 * ALL DEFINITIONS live in src/pilot (metrics.ts, pinned by fixture tests in
 * task 2.2 plus the task 2.4 repair-split tests; report.ts builds the
 * model). This script only loads rows, maps them into `ReportInput` and
 * renders — no gate math here, so a report can never quietly disagree with
 * the tests.
 *
 * Group semantics follow buildReport: groups split by the price the pilot
 * PAYS (priceConverted); group metrics cover ACTIVE pilots; the pilot
 * listing shows everyone. Approvals are deduped to the earliest approvedAt
 * per (workflow, version) here (devices duplicate approvals — design
 * decision 3); a schedule is live when any registration row has
 * withdrawn_at null. Workflow declared sites come from the LATEST version's
 * doc.permissions.domains, defensively (malformed/missing → []).
 *
 * Read-only: no writes, no HTTP route, no auth surface. Run with the
 * production env over SSH (DATABASE_URL in /etc/bwa/bwa.env).
 *
 * Run (from the repo root or apps/backend):
 *   pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts [--format <markdown|csv>] [--end <date|iso>] [--out <path>]
 */

const USAGE = `Render the phase 2 gate report (add-pilot-instrumentation task 2.3).

Usage:
  gate-report.ts [--format <markdown|csv>] [--end <date|iso>] [--out <path>]

Flags:
  --format <markdown|csv>  Output format (default markdown). Markdown mirrors
                           docs/pilot/gate-report-template.md; CSV is ONE flat
                           table with the header line
                           section,item,metric,value,raw,threshold,verdict.
  --end <date|iso>         Report end anchoring every window (default: now).
                           YYYY-MM-DD → that day's UTC midnight; full ISO instants work.
  --out <path>             Write the report to a file (utf8) instead of stdout.

Read-only. With no pilot records it prints exactly "no pilot records yet" and
exits 0 (both formats). Quiet otherwise — Markdown/CSV only.

Run:
  pnpm --filter @bwa/backend exec tsx scripts/gate-report.ts [--format <markdown|csv>] [--end <date|iso>] [--out <path>]
DATABASE_URL comes from the environment (production: /etc/bwa/bwa.env). --help
touches neither the environment nor the database.`

/* ------------------------------------------------------------------ */
/* Fixed render order                                                  */
/* ------------------------------------------------------------------ */

/** Groups always render in this order: the two price groups, then the total. */
const GROUP_ORDER: readonly GroupKey[] = ['15', '39', 'total']

const GROUP_CELL: Record<GroupKey, string> = { '15': '$15', '39': '$39', 'total': 'Total' }

const CSV_ITEM: Record<GroupKey, string> = { '15': '15', '39': '39', 'total': 'total' }

/** All eight run states, the report's fixed column order (none may be dropped). */
const RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed-and-notified',
  'expired-missed',
  'skipped-duplicate',
  'skipped-superseded',
  'stopped-by-user',
  'sign-in-requested',
  'ask-human',
]

/* ------------------------------------------------------------------ */
/* Flags                                                               */
/* ------------------------------------------------------------------ */

interface Options {
  format: 'markdown' | 'csv'
  /** null = default (now). */
  end: Date | null
  out: string
}

function parseOptions(argv: string[]): Options {
  const options: Options = { format: 'markdown', end: null, out: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--format':
        if (value !== 'markdown' && value !== 'csv') fail(`--format must be markdown or csv, got "${value}"`, USAGE)
        options.format = value
        break
      case '--end': options.end = parseDateInput('--end', value.trim()); break
      case '--out': options.out = value.trim(); break
      default: fail(`unknown flag ${flag}`, USAGE)
    }
  })
  return options
}

async function main(): Promise<void> {
  tolerateBrokenPipe()
  const options = parseOptions(process.argv.slice(2))
  const { db, pool } = openDb()
  try {
    const input = await loadReportInput(db, options.end ?? new Date())
    if (input.accounts.length === 0) {
      console.log('no pilot records yet')
      return
    }
    const model = buildReport(input)
    const text = options.format === 'csv' ? renderCsv(model) : renderMarkdown(model)
    if (options.out === '') process.stdout.write(text)
    else await writeFile(options.out, text, 'utf8')
  } finally {
    await pool.end()
  }
}

/* ------------------------------------------------------------------ */
/* Loading: tables → ReportInput                                       */
/* ------------------------------------------------------------------ */

async function loadReportInput(db: Db, reportEnd: Date): Promise<ReportInput> {
  const pilots = await db
    .select({ record: pilotAccounts, email: user.email })
    .from(pilotAccounts)
    .leftJoin(user, eq(pilotAccounts.accountId, user.id))
  if (pilots.length === 0) {
    return emptyInput(reportEnd)
  }
  const accountIds = pilots.map((row) => row.record.accountId)

  const payments = await db.select().from(pilotPayments).where(inArray(pilotPayments.accountId, accountIds))
  const supportEntries = await db.select().from(supportLog).where(inArray(supportLog.accountId, accountIds))
  const workflowRows = await db.select().from(workflows).where(inArray(workflows.accountId, accountIds))
  const workflowIds = workflowRows.map((row) => row.id)

  // LATEST version per workflow → its declared sites (doc.permissions.domains);
  // every version's provenance (add-launch-metrics task 1.2 column) → the
  // repairs split (task 2.4). Provenance is parsed defensively here (the
  // same parseVersionProvenance the sync path stores with), so a malformed
  // value simply arrives absent → the split reads it as unknown.
  const versionRows = await db
    .select({
      workflowId: workflowVersions.workflowId,
      version: workflowVersions.version,
      doc: workflowVersions.doc,
      provenance: workflowVersions.provenance,
    })
    .from(workflowVersions)
    .where(inArray(workflowVersions.workflowId, workflowIds))
  const latestVersionByWorkflow = new Map<string, { version: number; doc: unknown }>()
  const provenanceByWorkflowVersion: Record<string, Record<number, VersionProvenanceJson>> = {}
  for (const row of versionRows) {
    const current = latestVersionByWorkflow.get(row.workflowId)
    if (!current || row.version > current.version) {
      latestVersionByWorkflow.set(row.workflowId, { version: row.version, doc: row.doc })
    }
    const provenance = parseVersionProvenance(row.provenance)
    if (provenance === null) continue // unknown provenance — the split lists it, never guesses
    const byVersion = (provenanceByWorkflowVersion[row.workflowId] ??= {})
    byVersion[row.version] = provenance
  }

  // Approvals: devices duplicate them — reduce to the EARLIEST approvedAt per
  // (workflowId, version) here, exactly what countRepairs expects (design decision 3).
  const approvalRows = await db
    .select()
    .from(deviceWorkflowApprovals)
    .where(inArray(deviceWorkflowApprovals.workflowId, workflowIds))
  const earliestByKey = new Map<string, { workflowId: string; version: number; approvedAt: Date }>()
  for (const row of approvalRows) {
    const key = `${row.workflowId}#${row.version}`
    const seen = earliestByKey.get(key)
    if (!seen || row.approvedAt.getTime() < seen.approvedAt.getTime()) {
      earliestByKey.set(key, { workflowId: row.workflowId, version: row.version, approvedAt: row.approvedAt })
    }
  }

  // Live = the workflow has ANY schedule registration with withdrawn_at null;
  // one ScheduleInput per workflow (buildReport reads the workflow's single entry).
  const scheduleRows = await db
    .select({ workflowId: scheduleRegistrations.workflowId, withdrawnAt: scheduleRegistrations.withdrawnAt })
    .from(scheduleRegistrations)
    .where(inArray(scheduleRegistrations.workflowId, workflowIds))
  const liveByWorkflow = new Map<string, boolean>()
  for (const row of scheduleRows) {
    const live = row.withdrawnAt === null
    liveByWorkflow.set(row.workflowId, (liveByWorkflow.get(row.workflowId) ?? false) || live)
  }

  // Expected runs carry the backend-confirmed state; the delivered run's
  // status rides along via runId (null when nothing was delivered).
  const expectedRunRows = await db
    .select({
      workflowId: expectedRuns.workflowId,
      dueTime: expectedRuns.dueTime,
      state: expectedRuns.state,
      runStatus: runs.status,
    })
    .from(expectedRuns)
    .leftJoin(runs, eq(expectedRuns.runId, runs.id))
    .where(inArray(expectedRuns.workflowId, workflowIds))

  // Run outcomes: the account rides the workflow row (runs has no account_id).
  const runRows = await db
    .select({
      workflowId: runs.workflowId,
      accountId: workflows.accountId,
      status: runs.status,
      startedAt: runs.startedAt,
      triggerKind: runs.triggerKind,
    })
    .from(runs)
    .innerJoin(workflows, eq(runs.workflowId, workflows.id))
    .where(inArray(runs.workflowId, workflowIds))

  // Run-raised sign-in requests survive only as email_log rows of kind 'sign-in'.
  const signInRows = await db
    .select({ accountId: emailLog.accountId, requestedAt: emailLog.createdAt })
    .from(emailLog)
    .where(and(eq(emailLog.kind, 'sign-in'), inArray(emailLog.accountId, accountIds)))

  return {
    accounts: pilots.map((row) => ({
      accountId: row.record.accountId,
      email: row.email ?? '(unknown account)',
      priceGroupSeen: row.record.priceGroupSeen,
      priceConverted: row.record.priceConverted,
      depositDollars: row.record.depositDollars,
      pilotStartAt: row.record.pilotStartAt,
      endedAt: row.record.endedAt,
    })),
    payments: payments.map((row) => ({
      accountId: row.accountId,
      paymentId: row.id,
      amountDollars: row.amountDollars,
      paidAt: row.paidAt,
      note: row.note,
    })),
    supportEntries: supportEntries.map((row) => ({
      accountId: row.accountId,
      bucket: row.bucket,
      blocks: row.blocks,
      happenedAt: row.happenedAt,
    })),
    workflows: workflowRows.map((row) => ({
      workflowId: row.id,
      accountId: row.accountId,
      name: row.name,
      sites: declaredSites(latestVersionByWorkflow.get(row.id)?.doc),
    })),
    expectedRuns: expectedRunRows.map((row) => ({
      workflowId: row.workflowId,
      dueTime: row.dueTime,
      state: row.state,
      runStatus: row.runStatus,
    })),
    schedules: workflowIds.map((workflowId) => ({ workflowId, live: liveByWorkflow.get(workflowId) ?? false })),
    approvals: [...earliestByKey.values()],
    runs: runRows.map((row) => ({
      workflowId: row.workflowId,
      accountId: row.accountId,
      status: row.status,
      startedAt: row.startedAt,
      triggerKind: row.triggerKind,
    })),
    signInRequests: signInRows.map((row) => ({ accountId: row.accountId, requestedAt: row.requestedAt })),
    provenanceByWorkflowVersion,
    reportEnd,
  }
}

function emptyInput(reportEnd: Date): ReportInput {
  return {
    accounts: [],
    payments: [],
    supportEntries: [],
    workflows: [],
    expectedRuns: [],
    schedules: [],
    approvals: [],
    runs: [],
    signInRequests: [],
    reportEnd,
  }
}

/** `doc.permissions.domains` of the latest version, defensively: anything malformed or missing → []. */
function declaredSites(doc: unknown): string[] {
  if (typeof doc !== 'object' || doc === null) return []
  const permissions = (doc as Record<string, unknown>).permissions
  if (typeof permissions !== 'object' || permissions === null) return []
  const domains = (permissions as Record<string, unknown>).domains
  if (!Array.isArray(domains)) return []
  return domains.filter((site): site is string => typeof site === 'string')
}

/* ------------------------------------------------------------------ */
/* Markdown renderer                                                   */
/* ------------------------------------------------------------------ */

/**
 * Exported for the fixture tests (add-launch-metrics task 2.4, like the
 * task 2.2 tests that pin the model): the rendering is pure over the model,
 * so the tests assert the Markdown shape without a database. Importing this
 * module does NOT run the script — see the direct-run guard at the bottom.
 */
export function renderMarkdown(model: ReportModel): string {
  const lines: string[] = []

  const pilots = model.pilots
  const at15 = pilots.filter((pilot) => pilot.priceConverted === 15).length
  const at39 = pilots.filter((pilot) => pilot.priceConverted === 39).length
  const active = pilots.filter((pilot) => pilot.active).length

  lines.push('# Phase 2 gate report', '')
  lines.push(`Report end: ${formatDateUtc(model.reportEnd)}. Pilots: ${pilots.length} (${at15} at $15, ${at39} at $39). Active: ${active}.`, '')

  // Gate shares — raw counts beside every share (small-numbers rule).
  lines.push('## Gate shares', '')
  lines.push('| Metric | Group | Share | Raw | Threshold | Verdict |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const key of GROUP_ORDER) {
    const group = model.groups[key]
    lines.push(
      `| Second-month payment | ${GROUP_CELL[key]} | ${sharePercent(group.secondMonthShare)} | ` +
        `${group.paidSecondMonth}/${group.activePilots} | ≥ 50% | ${verdictMarkdown(group.secondMonthVerdict)} |`,
    )
    lines.push(
      `| Workflows live at four weeks | ${GROUP_CELL[key]} | ${sharePercent(group.livenessShare)} | ` +
        `${group.liveWorkflows}/${group.eligibleWorkflows} | ≥ 70% | ${verdictMarkdown(group.livenessVerdict)} |`,
    )
  }
  lines.push('')

  // Support minutes — the pricing gate reads ONLY the ongoing column; setup
  // sits beside it, and the raw bucket totals close the table (one table,
  // chosen over a second totals table).
  lines.push('## Support minutes per paying customer per month', '')
  lines.push(
    '| Group | Ongoing (the pricing gate reads this) | Setup (beside it, not counted) | Paying customers | Paying-customer months | Total ongoing | Total setup |',
  )
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const key of GROUP_ORDER) {
    const group = model.groups[key]
    lines.push(
      `| ${GROUP_CELL[key]} | ${rate1(group.ongoingPerPayingCustomerPerMonth)} | ${rate1(group.setupPerPayingCustomerPerMonth)} | ` +
        `${group.payingCustomers} | ${group.payingCustomerMonths} | ${group.ongoingMinutes} | ${group.setupMinutes} |`,
    )
  }
  lines.push('')

  // Repairs per workflow per month — the total stays authoritative; the
  // self-applied / approved columns split it by version provenance (task
  // 2.4), and unknown-provenance versions are listed, never guessed.
  lines.push('## Repairs per workflow per month', '')
  lines.push('| Group | Repairs | Self-applied | Approved | Workflow months | Rate |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const key of GROUP_ORDER) {
    const group = model.groups[key]
    lines.push(
      `| ${GROUP_CELL[key]} | ${group.repairs} | ${group.repairsSelfApplied} | ${group.repairsApproved} | ` +
        `${group.workflowMonths} | ${rate2(group.repairsPerWorkflowPerMonth)} |`,
    )
  }
  const unknownVersions = model.groups.total.repairsUnknown
  if (unknownVersions.length > 0) {
    lines.push('')
    lines.push(
      `Unknown repair provenance (listed, not guessed): ${unknownVersions.map((version) => `${version.workflowId} v${version.version}`).join(', ')}`,
    )
  }
  lines.push('')

  lines.push('## Run outcomes by state (scheduled runs, whole pilot)', '')
  lines.push(`| Group | ${RUN_STATUSES.join(' | ')} |`)
  lines.push(`| --- | ${RUN_STATUSES.map(() => '---').join(' | ')} |`)
  for (const key of GROUP_ORDER) {
    const group = model.groups[key]
    lines.push(`| ${GROUP_CELL[key]} | ${RUN_STATUSES.map((status) => group.outcomes[status]).join(' | ')} |`)
  }
  lines.push('')

  // Sign-in requests per site — per-SITE totals across all ACTIVE pilots
  // (the TOTAL group's attribution), plus every ambiguous account.
  lines.push('## Sign-in requests per site', '')
  const signIn = model.groups.total.signIn
  if (signIn.total === 0) {
    lines.push('No sign-in requests recorded.')
  } else {
    lines.push('| Account | Site | Requests |')
    lines.push('| --- | --- | --- |')
    const siteEmails = emailsBySite(model)
    for (const siteCount of signIn.bySite) {
      const emails = siteEmails.get(siteCount.site) ?? []
      lines.push(`| ${emails.join(', ')} | ${siteCount.site} | ${siteCount.count} |`)
    }
    for (const ambiguous of signIn.ambiguous) {
      const declared =
        ambiguous.sites.length > 0 ? `unattributed (declared: ${ambiguous.sites.join(', ')})` : 'unattributed (no declared sites)'
      lines.push(`| ${emailOf(model, ambiguous.accountId)} | ${declared} | ${ambiguous.count} |`)
    }
  }
  lines.push('')

  lines.push('## Pilots', '')
  lines.push(
    '| Account | Seen | Pays | Start | Active | Paid 2nd month | Net payments | Ongoing min | Setup min | Last support entry | Workflows live/judged | Repairs | Sign-ins |',
  )
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const pilot of pilots) {
    const judged = pilot.workflows.filter((workflow) => workflow.eligible).length
    lines.push(
      `| ${pilot.email} | $${pilot.priceGroupSeen} | $${pilot.priceConverted} | ${formatDateUtc(pilot.pilotStartAt)} | ` +
        `${activeCell(pilot.active, pilot.endedAt)} | ${pilot.paidSecondMonth ? 'yes' : 'no'} | ${pilot.paymentsNetDollars} | ` +
        `${pilot.ongoingMinutes} | ${pilot.setupMinutes} | ${pilot.lastSupportEntryAt ? formatDateUtc(pilot.lastSupportEntryAt) : '—'} | ` +
        `${pilot.liveWorkflowCount}/${judged} | ${pilot.repairs} | ${pilot.signInRequests} |`,
    )
  }
  return lines.join('\n') + '\n'
}

function activeCell(active: boolean, endedAt: Date | null): string {
  if (active) return 'yes'
  return `no (ended ${endedAt === null ? 'unknown' : formatDateUtc(endedAt)})`
}

function emailOf(model: ReportModel, accountId: string): string {
  const pilot = model.pilots.find((row) => row.accountId === accountId)
  return pilot?.email ?? accountId
}

/** Which active pilots declare a site — one email, or a sorted list when a site spans accounts. */
function emailsBySite(model: ReportModel): Map<string, string[]> {
  const bySite = new Map<string, Set<string>>()
  for (const pilot of model.pilots) {
    if (!pilot.active) continue
    for (const workflow of pilot.workflows) {
      for (const site of workflow.sites) {
        const emails = bySite.get(site)
        if (emails) emails.add(pilot.email)
        else bySite.set(site, new Set([pilot.email]))
      }
    }
  }
  return new Map([...bySite].map(([site, emails]) => [site, [...emails].sort()]))
}

function sharePercent(share: number | null): string {
  return share === null ? '—' : `${(share * 100).toFixed(1)}%`
}

/** The verdict cell: undecided renders bold with its reason; no denominator → no data. */
function verdictMarkdown(verdict: ShareVerdict | null): string {
  if (verdict === null) return 'no data'
  return verdict === 'undecided' ? '**undecided (within one user)**' : verdict
}

function rate1(rate: number | null): string {
  return rate === null ? '—' : rate.toFixed(1)
}

function rate2(rate: number | null): string {
  return rate === null ? '—' : rate.toFixed(2)
}

/* ------------------------------------------------------------------ */
/* CSV renderer: one flat table for the ledger                         */
/* ------------------------------------------------------------------ */

const CSV_HEADER = 'section,item,metric,value,raw,threshold,verdict'

/** `workflowId#version` entries joined by `;` for the CSV `raw` column (csvField quotes on `;`). */
function csvVersionList(versions: RepairVersion[]): string {
  return versions.map((version) => `${version.workflowId}#${version.version}`).join(';')
}

/** Exported for the fixture tests (add-launch-metrics task 2.4) — pure over the model. */
export function renderCsv(model: ReportModel): string {
  const lines: string[] = [CSV_HEADER]

  for (const key of GROUP_ORDER) {
    const group = model.groups[key]
    const item = CSV_ITEM[key]
    lines.push(csvLine(['gate-share', item, 'second-month-payment', fraction4(group.secondMonthShare), `${group.paidSecondMonth}/${group.activePilots}`, '>=0.5', csvVerdict(group.secondMonthVerdict)]))
    lines.push(csvLine(['gate-share', item, 'liveness-at-four-weeks', fraction4(group.livenessShare), `${group.liveWorkflows}/${group.eligibleWorkflows}`, '>=0.7', csvVerdict(group.livenessVerdict)]))
    lines.push(csvLine(['support', item, 'ongoing-per-paying-customer-per-month', rateOrEmpty1(group.ongoingPerPayingCustomerPerMonth), `${group.ongoingMinutes}min/${group.payingCustomerMonths}mo`, '', '']))
    lines.push(csvLine(['support', item, 'setup-per-paying-customer-per-month', rateOrEmpty1(group.setupPerPayingCustomerPerMonth), `${group.setupMinutes}min/${group.payingCustomerMonths}mo`, '', '']))
    lines.push(csvLine(['repairs', item, 'repairs-per-workflow-per-month', rateOrEmpty2(group.repairsPerWorkflowPerMonth), `${group.repairs}/${group.workflowMonths}mo`, '', '']))
    // The split (task 2.4) sits beside the repairs row: the total stays
    // authoritative, unknown provenance carries the workflow#version list
    // in `raw` (csvField quotes it — the separator is a semicolon).
    lines.push(csvLine(['repairs', item, 'repairs-self-applied', String(group.repairsSelfApplied), String(group.repairsSelfApplied), '', '']))
    lines.push(csvLine(['repairs', item, 'repairs-approved', String(group.repairsApproved), String(group.repairsApproved), '', '']))
    lines.push(csvLine(['repairs', item, 'repairs-unknown-provenance', String(group.repairsUnknown.length), csvVersionList(group.repairsUnknown), '', '']))
    for (const status of RUN_STATUSES) {
      lines.push(csvLine(['outcome', item, status, String(group.outcomes[status]), '', '', '']))
    }
  }

  // Sign-in rows come from the TOTAL group's attribution (per site, plus the ambiguous accounts).
  const signIn = model.groups.total.signIn
  for (const siteCount of signIn.bySite) {
    lines.push(csvLine(['sign-in', siteCount.site, 'sign-in-requests', String(siteCount.count), String(siteCount.count), '', '']))
  }
  for (const ambiguous of signIn.ambiguous) {
    lines.push(csvLine(['sign-in', `unattributed:${ambiguous.accountId}`, 'sign-in-requests', String(ambiguous.count), String(ambiguous.count), '', '']))
  }

  for (const pilot of model.pilots) {
    const judged = pilot.workflows.filter((workflow) => workflow.eligible).length
    const item = pilot.email
    const activeValue = pilot.active ? 'true' : `false;ended=${pilot.endedAt === null ? 'unknown' : formatDateUtc(pilot.endedAt)}`
    lines.push(csvLine(['pilot', item, 'price-group-seen', String(pilot.priceGroupSeen), '', '', '']))
    lines.push(csvLine(['pilot', item, 'price-converted', String(pilot.priceConverted), '', '', '']))
    lines.push(csvLine(['pilot', item, 'pilot-start', formatDateUtc(pilot.pilotStartAt), '', '', '']))
    // csvField keeps the ended suffix inside quotes (it quotes on `;`).
    lines.push(csvLine(['pilot', item, 'active', activeValue, '', '', '']))
    lines.push(csvLine(['pilot', item, 'paid-second-month', pilot.paidSecondMonth ? 'true' : 'false', '', '', '']))
    lines.push(csvLine(['pilot', item, 'net-payments', String(pilot.paymentsNetDollars), '', '', '']))
    lines.push(csvLine(['pilot', item, 'ongoing-minutes', String(pilot.ongoingMinutes), '', '', '']))
    lines.push(csvLine(['pilot', item, 'setup-minutes', String(pilot.setupMinutes), '', '', '']))
    lines.push(csvLine(['pilot', item, 'last-support-entry', pilot.lastSupportEntryAt === null ? '' : formatDateUtc(pilot.lastSupportEntryAt), '', '', '']))
    lines.push(csvLine(['pilot', item, 'workflows-live', String(pilot.liveWorkflowCount), '', '', '']))
    lines.push(csvLine(['pilot', item, 'workflows-judged', String(judged), '', '', '']))
    lines.push(csvLine(['pilot', item, 'repairs', String(pilot.repairs), '', '', '']))
    lines.push(csvLine(['pilot', item, 'sign-in-requests', String(pilot.signInRequests), '', '', '']))
  }

  return lines.join('\n') + '\n'
}

/** CSV escaping: wrap in double quotes when the field carries a comma, quote, newline — or a semicolon, because the `active` pilot field appends `;ended=<date>` and stays quoted (embedded quotes double). */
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

function rateOrEmpty1(rate: number | null): string {
  return rate === null ? '' : rate.toFixed(1)
}

function rateOrEmpty2(rate: number | null): string {
  return rate === null ? '' : rate.toFixed(2)
}

// Expected failures exit through fail() above; anything unexpected (a
// database error, a bug) still surfaces as one readable line, not a trace.
// The guard keeps the script from running on IMPORT: the fixture tests
// (add-launch-metrics task 2.4) import renderMarkdown/renderCsv from this
// module and must not open the database — only a direct
// `tsx scripts/gate-report.ts` invocation executes main().
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
