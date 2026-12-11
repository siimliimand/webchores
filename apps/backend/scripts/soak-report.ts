import { writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm'
import {
  fail,
  formatDateUtc,
  forEachFlag,
  openDb,
  parseDateInput,
  resolveUserByEmail,
  tolerateBrokenPipe,
} from './pilot-cli-shared.js'
import type { Db } from '../src/db/client.js'
import { deviceContactDays, devices, emailLog, expectedRuns, runWaits, runs, stepLogs, workflowVersions, workflows } from '../src/db/schema.js'
import { DEFAULT_RETENTION_DAYS } from '../src/jobs/retention.js'
import {
  auditExpectedRuns,
  deviceContactStats,
  downloadMethodTable,
  offlineEmailCounts,
  siteSessionStats,
  unattributedWaitCount,
  CONTACTS_PER_DAY_AT_CADENCE,
  type CaptureMethod,
  type SiteSessionStats,
  type SilentFailure,
} from '../src/soak/metrics.js'
import type { SoakInput } from '../src/soak/types.js'

/**
 * Soak evidence report CLI (add-soak-evidence-report tasks 2.1–2.3): one
 * command that prints every phase 1 soak gate number for a window —
 *
 * - the no-silent-failure audit (design decision 4): every expected run in
 *   the window with its verdict, silent failures listed by workflow and due
 *   time, and a pass line that holds only at zero;
 * - the session-lifetime table per site (design decision 3): sign-in
 *   requests, median and longest signed-in span, open spans;
 * - the per-site download-method table (task 1.1's capture method);
 * - contacts per device per day against the 15-minute cadence and the
 *   offline-period emails sent in the window (decision 007's revisit
 *   measurements).
 *
 * ALL DEFINITIONS live in src/soak (metrics.ts, pinned by fixture tests);
 * this script only loads rows, maps them into `SoakInput` and renders — no
 * soak math here, so a report can never quietly disagree with the tests.
 *
 * RETENTION HONESTY (design decision 6): the report refuses a window that
 * starts before the retained run data — run logs are kept 30 days (env
 * JOBS_RETENTION_LOG_DAYS), and a window older than that would undercount
 * without this guard. The error names the limit.
 *
 * Read-only: no writes, no HTTP route, no auth surface. Run with the
 * production env over SSH (DATABASE_URL in /etc/bwa/bwa.env).
 *
 * Run:
 *   pnpm --filter @bwa/backend soak-report --since 2026-12-01 [--until 2026-12-15] [--account <email>] [--csv] [--out <path>]
 * DATABASE_URL comes from the environment. --help touches neither the
 * environment nor the database.
 */

const USAGE = `Render the phase 1 soak evidence report (add-soak-evidence-report).

Usage:
  soak-report.ts --since <date|iso> [--until <date|iso>] [--account <email>] [--csv] [--out <path>]

Flags:
  --since <date|iso>       Window start (REQUIRED). YYYY-MM-DD → that day's UTC
                           midnight; full ISO instants work. The window may not
                           start before the retained run data (30 days, env
                           JOBS_RETENTION_LOG_DAYS) — the report refuses and
                           names the limit rather than undercount.
  --until <date|iso>       Window end (default: now). YYYY-MM-DD → that day's
                           UTC midnight (the same reading as gate-report's
                           --end); full ISO instants work.
  --account <email>        Restrict every table to one account (exact match).
  --csv                    One flat CSV table instead of Markdown.
  --out <path>             Write the report to a file (utf8) instead of stdout.

Read-only. With no soak rows at all it prints exactly "no soak records yet"
and exits 0 (both formats). Quiet otherwise — Markdown/CSV only.

Run:
  pnpm --filter @bwa/backend soak-report --since <date|iso> [--until <date|iso>] [--account <email>] [--csv] [--out <path>]
DATABASE_URL comes from the environment (production: /etc/bwa/bwa.env).`

/* ------------------------------------------------------------------ */
/* Flags                                                               */
/* ------------------------------------------------------------------ */

interface Options {
  since: Date | null
  /** null = default (now). */
  until: Date | null
  account: string
  csv: boolean
  out: string
}

function parseOptions(argv: string[]): Options {
  const options: Options = { since: null, until: null, account: '', csv: false, out: '' }
  forEachFlag(argv, USAGE, (flag, value) => {
    switch (flag) {
      case '--since': options.since = parseDateInput('--since', value.trim()); break
      case '--until': options.until = parseDateInput('--until', value.trim()); break
      case '--account': options.account = value.trim(); break
      case '--csv': options.csv = true; break
      case '--out': options.out = value.trim(); break
      default: fail(`unknown flag ${flag}`, USAGE)
    }
  })
  if (options.since === null) fail('--since is required (the window the report covers)', USAGE)
  if (options.until !== null && options.until.getTime() <= options.since.getTime()) {
    fail(`--until must be after --since`)
  }
  return options
}

/**
 * The retention window the running deployment keeps (env override, spec default 30).
 */
export function retentionDaysEnv(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.JOBS_RETENTION_LOG_DAYS
  if (raw === undefined || raw === '') return DEFAULT_RETENTION_DAYS
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`JOBS_RETENTION_LOG_DAYS "${raw}" is not a positive whole number of days`)
  }
  return parsed
}

/**
 * The retention guard (design decision 6, spec "Window too old"): refuse a
 * window starting before the oldest possibly-retained row — the wait rows
 * and step logs are pruned with the 30-day window, so an older --since
 * would print a smaller number as if it were the whole truth. Throws with
 * the named limit; main's catch prints it as `error: …` and exits 1.
 * Exported for the fixture tests.
 */
export function refuseWindowOlderThanRetention(since: Date, now: Date, days: number): void {
  const oldest = new Date(now.getTime() - days * 24 * 60 * 60 * 1000)
  if (since.getTime() < oldest.getTime()) {
    throw new Error(
      `--since ${formatDateUtc(since)} is older than the retained run data — run logs are kept for ` +
        `${days} days, so this report can only cover windows starting on or after ${formatDateUtc(oldest)}; ` +
        `a late report must not quietly undercount`,
    )
  }
}

async function main(): Promise<void> {
  tolerateBrokenPipe()
  const options = parseOptions(process.argv.slice(2))
  const now = new Date()
  refuseWindowOlderThanRetention(options.since!, now, retentionDaysEnv())
  const { db, pool } = openDb()
  try {
    const accountId = options.account === '' ? null : (await resolveUserByEmail(db, options.account)).id
    const input = await loadSoakInput(db, options.since!, options.until ?? now, accountId)
    if (
      input.expectedRuns.length === 0 &&
      input.waits.length === 0 &&
      input.downloads.length === 0 &&
      input.contactDays.length === 0 &&
      input.offlineEmails.length === 0
    ) {
      console.log('no soak records yet')
      return
    }
    const audit = auditExpectedRuns(input)
    const sessions = siteSessionStats(input)
    const methods = downloadMethodTable(input)
    const contacts = deviceContactStats(input)
    const offline = offlineEmailCounts(input)
    const unattributedWaits = unattributedWaitCount(input)
    const text = options.csv
      ? renderCsv({ audit, sessions, methods, contacts, offline })
      : renderMarkdown({
          since: input.since,
          until: input.until,
          audit,
          sessions,
          methods,
          contacts,
          offline,
          unattributedWaits,
        })
    if (options.out === '') process.stdout.write(text)
    else await writeFile(options.out, text, 'utf8')
  } finally {
    await pool.end()
  }
}

/* ------------------------------------------------------------------ */
/* Loading: tables → SoakInput                                         */
/* ------------------------------------------------------------------ */

/** Exported for the integration test (task 2.3) — the same loader the CLI runs. */
export async function loadSoakInput(db: Db, since: Date, until: Date, accountId: string | null): Promise<SoakInput> {
  // The workflow rows scope every other query to the account (runs and
  // expected_runs carry no account id — the account rides the workflow).
  const workflowRows = accountId === null
    ? await db.select({ id: workflows.id, accountId: workflows.accountId, name: workflows.name }).from(workflows)
    : await db.select({ id: workflows.id, accountId: workflows.accountId, name: workflows.name }).from(workflows).where(eq(workflows.accountId, accountId))
  const workflowById = new Map(workflowRows.map((row) => [row.id, row]))
  const workflowIds = workflowRows.map((row) => row.id)

  if (workflowIds.length === 0) {
    return { since, until, expectedRuns: [], waits: [], downloads: [], workflowSites: [], contactDays: [], offlineEmails: [] }
  }

  // The audit rows: expected runs in the window (by due time), with the
  // delivered run's final status attached.
  const expectedRunRows = await db
    .select({
      workflowId: expectedRuns.workflowId,
      dueTime: expectedRuns.dueTime,
      lateWindowEnd: expectedRuns.lateWindowEnd,
      state: expectedRuns.state,
      withdrawnAt: expectedRuns.withdrawnAt,
      runStatus: runs.status,
    })
    .from(expectedRuns)
    .leftJoin(runs, eq(expectedRuns.runId, runs.id))
    .where(and(gte(expectedRuns.dueTime, since), lte(expectedRuns.dueTime, until), inArray(expectedRuns.workflowId, workflowIds)))

  // The wait history (task 1.3): the run's FINAL status rides along — a wait
  // whose run expired must not start a signed-in span (design decision 3).
  const waitRows = await db
    .select({
      accountId: workflows.accountId,
      kind: runWaits.kind,
      siteOrigin: runWaits.siteOrigin,
      startedAt: runWaits.startedAt,
      endedAt: runWaits.endedAt,
      runStatus: runs.status,
    })
    .from(runWaits)
    .innerJoin(runs, eq(runWaits.runId, runs.id))
    .innerJoin(workflows, eq(runs.workflowId, workflows.id))
    .where(
      accountId === null
        ? and(gte(runWaits.startedAt, since), lte(runWaits.startedAt, until))
        : and(gte(runWaits.startedAt, since), lte(runWaits.startedAt, until), eq(workflows.accountId, accountId)),
    )

  // Download step logs in the window — the capture method rides the step
  // log entry (task 1.1). Steps with a null method count as "unknown".
  const downloadRows = await db
    .select({
      workflowId: runs.workflowId,
      accountId: workflows.accountId,
      captureMethod: stepLogs.captureMethod,
    })
    .from(stepLogs)
    .innerJoin(runs, eq(stepLogs.runId, runs.id))
    .innerJoin(workflows, eq(runs.workflowId, workflows.id))
    .where(
      and(
        eq(stepLogs.type, 'download'),
        gte(stepLogs.startedAt, since),
        lte(stepLogs.startedAt, until),
        inArray(runs.workflowId, workflowIds),
      ),
    )

  // Declared sites per workflow: the LATEST version's doc.permissions.domains
  // (the same defensive read the gate report does).
  const versionRows = await db
    .select({ workflowId: workflowVersions.workflowId, version: workflowVersions.version, doc: workflowVersions.doc })
    .from(workflowVersions)
    .where(inArray(workflowVersions.workflowId, workflowIds))
    .orderBy(asc(workflowVersions.version))
  const latestDoc = new Map<string, unknown>()
  for (const row of versionRows) latestDoc.set(row.workflowId, row.doc)
  const workflowSites = workflowRows.map((row) => ({ workflowId: row.id, sites: declaredSites(latestDoc.get(row.id)) }))

  // Contact-day aggregates: device-scoped, so the account rides the device.
  const contactRows = await db
    .select({
      deviceId: deviceContactDays.deviceId,
      deviceName: devices.name,
      day: deviceContactDays.day,
      count: deviceContactDays.count,
    })
    .from(deviceContactDays)
    .innerJoin(devices, eq(deviceContactDays.deviceId, devices.id))
    .where(
      accountId === null
        ? and(gte(deviceContactDays.day, formatDateUtc(since)), lte(deviceContactDays.day, formatDateUtc(until)))
        : and(gte(deviceContactDays.day, formatDateUtc(since)), lte(deviceContactDays.day, formatDateUtc(until)), eq(devices.accountId, accountId)),
    )

  // Offline-period emails (decision 007's second measurement).
  const offlineRows = await db
    .select({ accountId: emailLog.accountId, sentAt: emailLog.createdAt })
    .from(emailLog)
    .where(
      accountId === null
        ? and(eq(emailLog.kind, 'offline-device'), gte(emailLog.createdAt, since), lte(emailLog.createdAt, until))
        : and(eq(emailLog.kind, 'offline-device'), gte(emailLog.createdAt, since), lte(emailLog.createdAt, until), eq(emailLog.accountId, accountId)),
    )

  return {
    since,
    until,
    expectedRuns: expectedRunRows.map((row) => ({
      workflowId: row.workflowId,
      accountId: workflowById.get(row.workflowId)?.accountId ?? '(unknown)',
      workflowName: workflowById.get(row.workflowId)?.name ?? '(unknown workflow)',
      dueTime: row.dueTime,
      lateWindowEnd: row.lateWindowEnd,
      state: row.state,
      withdrawnAt: row.withdrawnAt,
      runStatus: row.runStatus,
    })),
    waits: waitRows.map((row) => ({
      accountId: row.accountId,
      kind: row.kind,
      siteOrigin: row.siteOrigin,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
      runStatus: row.runStatus,
    })),
    downloads: downloadRows.map((row) => ({
      workflowId: row.workflowId,
      accountId: row.accountId,
      captureMethod: (row.captureMethod ?? null) as SoakInput['downloads'][number]['captureMethod'],
    })),
    workflowSites,
    contactDays: contactRows.map((row) => ({ deviceId: row.deviceId, deviceName: row.deviceName, day: row.day, count: row.count })),
    offlineEmails: offlineRows.map((row) => ({ accountId: row.accountId, sentAt: row.sentAt })),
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
/* Shared render model (both formats read this one shape)              */
/* ------------------------------------------------------------------ */

export interface SoakRenderModel {
  audit: ReturnType<typeof auditExpectedRuns>
  sessions: ReturnType<typeof siteSessionStats>
  methods: ReturnType<typeof downloadMethodTable>
  contacts: ReturnType<typeof deviceContactStats>
  offline: ReturnType<typeof offlineEmailCounts>
}

/* ------------------------------------------------------------------ */
/* Markdown renderer                                                   */
/* ------------------------------------------------------------------ */

/**
 * Exported for the fixture tests (task 2.1/2.2 pin the shape): pure over
 * the model. Importing this module does NOT run the script — see the
 * direct-run guard at the bottom.
 */
export function renderMarkdown(
  model: SoakRenderModel & { since: Date; until: Date; unattributedWaits: number },
): string {
  const lines: string[] = []
  const days = Math.max(1, Math.round((model.until.getTime() - model.since.getTime()) / (24 * 60 * 60 * 1000)))

  lines.push('# Soak evidence report', '')
  lines.push(`Window: ${formatDateUtc(model.since)} → ${formatDateUtc(model.until)} (${days} days).`, '')

  // The audit — the pass line the gate meeting reads first.
  const audit = model.audit
  lines.push('## No-silent-failure audit', '')
  lines.push(
    audit.passed
      ? `Expected runs judged: ${audit.judged}. Silent failures: ${audit.failures.length} — zero silent failures: PASS.`
      : `Expected runs judged: ${audit.judged}. Silent failures: ${audit.failures.length} — zero silent failures: FAIL.`,
    '',
  )
  if (audit.failures.length > 0) {
    lines.push('| Workflow | Account | Due (UTC) | Expected-run state | Reason |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const failure of audit.failures) {
      lines.push(
        `| ${failure.workflowName} | ${failure.accountId} | ${failure.dueTime.toISOString()} | ${failure.state} | ${reasonText(failure)} |`,
      )
    }
    lines.push('')
  }
  if (audit.pending.length > 0) {
    lines.push(`Pending occurrences (late window still open, no result yet — not judged): ${audit.pending.length}`)
    for (const row of audit.pending) {
      lines.push(`- ${row.workflowName} — due ${row.dueTime.toISOString()}, window open until ${row.lateWindowEnd.toISOString()}`)
    }
    lines.push('')
  }
  if (audit.withdrawn.length > 0) {
    lines.push(`Withdrawn occurrences (listed separately, not counted): ${audit.withdrawn.length}`)
    for (const row of audit.withdrawn) {
      lines.push(`- ${row.workflowName} — due ${row.dueTime.toISOString()}`)
    }
    lines.push('')
  }

  // Session lifetime per site — the Final Plan 2.7 table.
  lines.push('## Session lifetime per site', '')
  if (model.sessions.length === 0 && model.unattributedWaits === 0) {
    lines.push('No sign-in requests recorded.')
  } else {
    lines.push('| Account | Site | Sign-in requests | Median signed-in span | Longest signed-in span | Open spans |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const site of model.sessions) {
      lines.push(
        `| ${site.accountId} | ${site.site} | ${site.requests} | ${medianCell(site)} | ${duration(site.longestMs)} | ` +
          `${site.open.length}${site.open.length > 0 ? ` (longest ${duration(Math.max(...site.open.map((span) => span.lengthMs)))} so far)` : ''} |`,
      )
    }
    if (model.unattributedWaits > 0) {
      lines.push('')
      lines.push(`Sign-in requests with no recorded origin (the device could not read the page): ${model.unattributedWaits}`)
    }
  }
  lines.push('')

  // Download methods per site (10.5's table).
  lines.push('## Download methods per site', '')
  if (model.methods.sites.length === 0 && model.methods.unattributed.length === 0) {
    lines.push('No downloads recorded.')
  } else {
    lines.push('| Site | fetch | blob-catch | watch | unknown |')
    lines.push('| --- | --- | --- | --- | --- |')
    for (const row of model.methods.sites) {
      lines.push(`| ${row.site} | ${row.counts.fetch} | ${row.counts['blob-catch']} | ${row.counts.watch} | ${row.unknown} |`)
    }
    for (const row of model.methods.unattributed) {
      const declared = row.declared.length > 0 ? row.declared.join(', ') : '(none declared)'
      lines.push(
        `| ${row.workflowId} (unattributed — ${row.reason === 'no-declared-site' ? 'no declared site' : 'several declared sites'}: ${declared}) | ` +
          `${row.counts.fetch} | ${row.counts['blob-catch']} | ${row.counts.watch} | ${row.unknown} |`,
      )
    }
  }
  lines.push('')

  // Contacts per device per day — decision 007's first measurement.
  lines.push('## Contacts per device per day', '')
  if (model.contacts.length === 0) {
    lines.push('No device contacts recorded.')
  } else {
    lines.push('| Device | Days in window | Days with contact | Contacts | Median/day | Lowest day | Expected/day at 15 min |')
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const row of model.contacts) {
      lines.push(
        `| ${row.deviceName} | ${row.windowDays} | ${row.daysWithContact} | ${row.totalContacts} | ${row.medianPerActiveDay} | ` +
          `${row.lowestDay === null ? '—' : `${row.lowestDay.day} (${row.lowestDay.count})`} | ${row.expectedPerDay} |`,
      )
    }
  }
  const offlineTotal = model.offline.reduce((sum, row) => sum + row.count, 0)
  lines.push('')
  lines.push(
    model.offline.length === 0
      ? 'Offline-period emails sent in the window: 0'
      : `Offline-period emails sent in the window: ${offlineTotal} (${model.offline.map((row) => `${row.accountId}: ${row.count}`).join(', ')})`,
  )
  return lines.join('\n') + '\n'
}

function reasonText(failure: SilentFailure): string {
  return failure.reason === 'no-result' ? 'no result delivered' : 'late window closed while the run was waiting'
}

function medianCell(site: SiteSessionStats): string {
  if (site.medianMs === null) return `too few (${site.closed.length} span${site.closed.length === 1 ? '' : 's'})`
  return duration(site.medianMs)
}

/** Humanized span length: day-scale spans print in days, short ones in hours/minutes. */
function duration(ms: number | null): string {
  if (ms === null) return '—'
  const minutes = ms / 60_000
  if (minutes < 1) return '<1 min'
  if (minutes < 60) return `${Math.round(minutes)} min`
  const hours = minutes / 60
  if (hours < 48) return `${hours.toFixed(1)} h`
  return `${(hours / 24).toFixed(1)} d`
}

/* ------------------------------------------------------------------ */
/* CSV renderer: one flat table for the ledger                         */
/* ------------------------------------------------------------------ */

const CSV_HEADER = 'section,item,metric,value'

/** Exported for the fixture tests — pure over the model. */
export function renderCsv(model: SoakRenderModel): string {
  const lines: string[] = [CSV_HEADER]

  lines.push(csvLine(['audit', 'expected-runs', 'judged', String(model.audit.judged)]))
  lines.push(csvLine(['audit', 'silent-failures', 'count', String(model.audit.failures.length)]))
  lines.push(csvLine(['audit', 'silent-failures', 'passed', model.audit.passed ? 'true' : 'false']))
  for (const failure of model.audit.failures) {
    lines.push(csvLine(['audit-failure', failure.workflowName, `due=${failure.dueTime.toISOString()}`, failure.state]))
  }
  lines.push(csvLine(['audit', 'pending', 'count', String(model.audit.pending.length)]))
  for (const row of model.audit.pending) {
    lines.push(csvLine(['audit-pending', row.workflowName, `due=${row.dueTime.toISOString()}`, `window-end=${row.lateWindowEnd.toISOString()}`]))
  }
  lines.push(csvLine(['audit', 'withdrawn', 'count', String(model.audit.withdrawn.length)]))
  for (const row of model.audit.withdrawn) {
    lines.push(csvLine(['audit-withdrawn', row.workflowName, `due=${row.dueTime.toISOString()}`, 'withdrawn']))
  }

  const METHODS: readonly CaptureMethod[] = ['fetch', 'blob-catch', 'watch']
  for (const site of model.sessions) {
    lines.push(csvLine(['session-lifetime', site.site, 'sign-in-requests', String(site.requests)]))
    lines.push(csvLine(['session-lifetime', site.site, 'median-signed-in-span-ms', site.medianMs === null ? 'too-few' : String(site.medianMs)]))
    lines.push(csvLine(['session-lifetime', site.site, 'longest-signed-in-span-ms', site.longestMs === null ? '' : String(site.longestMs)]))
    lines.push(csvLine(['session-lifetime', site.site, 'open-spans', String(site.open.length)]))
  }
  for (const row of model.methods.sites) {
    for (const method of METHODS) lines.push(csvLine(['download-methods', row.site, method, String(row.counts[method])]))
    lines.push(csvLine(['download-methods', row.site, 'unknown', String(row.unknown)]))
  }
  for (const row of model.methods.unattributed) {
    for (const method of METHODS) lines.push(csvLine(['download-methods', `unattributed:${row.workflowId}`, method, String(row.counts[method])]))
    lines.push(csvLine(['download-methods', `unattributed:${row.workflowId}`, 'unknown', String(row.unknown)]))
  }

  for (const row of model.contacts) {
    lines.push(csvLine(['contacts', row.deviceName, 'days-with-contact', String(row.daysWithContact)]))
    lines.push(csvLine(['contacts', row.deviceName, 'total-contacts', String(row.totalContacts)]))
    lines.push(csvLine(['contacts', row.deviceName, 'median-per-active-day', String(row.medianPerActiveDay)]))
    lines.push(csvLine(['contacts', row.deviceName, 'expected-per-day', String(CONTACTS_PER_DAY_AT_CADENCE)]))
  }
  lines.push(csvLine(['offline-emails', 'window', 'sent', String(model.offline.reduce((sum, row) => sum + row.count, 0))]))

  return lines.join('\n') + '\n'
}

function csvLine(fields: string[]): string {
  return fields.map((field) => (/[",\n\r]/.test(field) ? `"${field.replaceAll('"', '""')}"` : field)).join(',')
}

// Expected failures exit through fail() above; anything unexpected (a
// database error, a bug) still surfaces as one readable line, not a trace.
// The guard keeps the script from running on IMPORT: the fixture tests
// import renderMarkdown/renderCsv/loadSoakInput from this module and must
// not open the database — only a direct `tsx scripts/soak-report.ts`
// invocation executes main().
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch((error: unknown) => {
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
}
