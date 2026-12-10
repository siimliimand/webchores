import { eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  accountSettings,
  deviceWorkflowApprovals,
  devices,
  emailLog,
  expectedRuns,
  pilotAccounts,
  pilotPayments,
  runs,
  scheduleRegistrations,
  session,
  stepLogs,
  supportLog,
  user,
  workflowVersions,
  workflows,
} from '../db/schema.js'
import { DEFAULT_OFFLINE_ALERT_DAYS } from '../settings.js'

/**
 * Account data export (add-account-data-rights task 1.5): the machine-readable
 * answer to "give me everything you hold about me". `streamAccountExport`
 * yields the document as JSON string CHUNKS — one per section, the long
 * sections chunked per row — so the response is streamed (Fastify
 * `Readable.from`) and no point in the pipeline ever holds the whole document
 * as one string. Nothing is persisted server-side: pure reads, no table
 * writes, no files.
 *
 * Sections, in order:
 * - `about`: the document's kind, generation instant and a short description
 *   of each section (so the file explains itself to its human reader).
 * - `account`: the Better Auth user row's identity fields (id, email, name,
 *   createdAt).
 * - `settings`: the account settings row, or the defaults when none was ever
 *   saved (mirrors the settings route's read semantics).
 * - `devices`: the device rows WITHOUT their token hashes (a hash of a secret
 *   is still sensitive material — the export proves the device existed, it
 *   does not hand out auth material).
 * - `workflows`: every workflow (including soft-deleted ones — a data export
 *   is complete) with ALL of its versions' stored envelopes (`doc` verbatim +
 *   `testCases` + the `active` marker) — the same envelope shape the sync
 *   backup stores.
 * - `emailLog`: every product email the backend sent (or tried to send) to
 *   the account — recipient address, kind, subject, delivery outcome.
 * - `schedules`: the device-held schedule state the backend mirrors — the
 *   schedule registrations (trigger JSON verbatim), the expected runs
 *   computed from them (chunked per row), and the per-device workflow
 *   approvals.
 * - `sessions`: every Better Auth session row WITHOUT its token (auth
 *   material, like device token hashes) — sign-in times, IP addresses and
 *   user agents are personal data the access request must be able to see.
 * - `pilot`: the operator-entered pilot records — the pilot account row
 *   (price group, deposit, free-text note), the append-only payment entries
 *   and the support-minute log (free-text notes).
 * - `runs`: every run of the account's devices with its step logs nested.
 *
 * Every query is scoped by the accountId (directly, or via the account's
 * devices/workflows): the export can only ever contain the requesting
 * account's own rows.
 */

export interface ExportDeps {
  db: Db
}

export interface StreamExportOptions {
  now?: Date
}

/** The `about` section: what this file is, and what each section holds. */
export interface ExportAbout {
  kind: 'bwa-account-export'
  generatedAt: string
  schema: Record<string, string>
}

/**
 * The chunked JSON document. Chunks concatenate to exactly one valid JSON
 * object; the potentially long sections (expected runs, email log, runs) are
 * chunked per row.
 */
export async function* streamAccountExport(deps: ExportDeps, accountId: string, options: StreamExportOptions = {}): AsyncGenerator<string> {
  const now = options.now ?? new Date()
  const db = deps.db

  // --- reads (all account-scoped) ------------------------------------------
  const [userRow] = await db
    .select({ id: user.id, email: user.email, name: user.name, createdAt: user.createdAt })
    .from(user)
    .where(eq(user.id, accountId))
    .limit(1)
  if (!userRow) throw new Error(`account export: user ${accountId} not found`)

  const [settingsRow] = await db
    .select({ offlineAlertAfterDays: accountSettings.offlineAlertAfterDays })
    .from(accountSettings)
    .where(eq(accountSettings.accountId, accountId))
    .limit(1)

  const deviceRows = await db
    .select({
      id: devices.id,
      name: devices.name,
      status: devices.status,
      createdAt: devices.createdAt,
      lastSeenAt: devices.lastSeenAt,
      removedAt: devices.removedAt,
      offlineNotifiedPeriodId: devices.offlineNotifiedPeriodId,
    })
    .from(devices)
    .where(eq(devices.accountId, accountId))
    .orderBy(devices.createdAt)
  const deviceIds = deviceRows.map((row) => row.id)

  const workflowRows = await db
    .select({ id: workflows.id, clientId: workflows.clientId, name: workflows.name, deletedAt: workflows.deletedAt })
    .from(workflows)
    .where(eq(workflows.accountId, accountId))
    .orderBy(workflows.clientId)
  const versionRows =
    workflowRows.length > 0
      ? await db
          .select({
            workflowId: workflowVersions.workflowId,
            version: workflowVersions.version,
            doc: workflowVersions.doc,
            importedAt: workflowVersions.importedAt,
          })
          .from(workflowVersions)
          .where(
            inArray(
              workflowVersions.workflowId,
              workflowRows.map((row) => row.id),
            ),
          )
          .orderBy(workflowVersions.version)
      : []

  const emailRows = await db
    .select()
    .from(emailLog)
    .where(eq(emailLog.accountId, accountId))
    .orderBy(emailLog.createdAt)

  const registrationRows =
    deviceIds.length > 0
      ? await db
          .select()
          .from(scheduleRegistrations)
          .where(inArray(scheduleRegistrations.deviceId, deviceIds))
          .orderBy(scheduleRegistrations.id)
      : []
  const approvalRows =
    deviceIds.length > 0
      ? await db
          .select()
          .from(deviceWorkflowApprovals)
          .where(inArray(deviceWorkflowApprovals.deviceId, deviceIds))
          .orderBy(deviceWorkflowApprovals.approvedAt)
      : []
  const expectedRunRows =
    deviceIds.length > 0
      ? await db
          .select()
          .from(expectedRuns)
          .where(inArray(expectedRuns.deviceId, deviceIds))
          .orderBy(expectedRuns.dueTime)
      : []

  // Better Auth sessions: sign-in instants, IP addresses and user agents are
  // personal data; the token column is auth material and never leaves.
  const sessionRows = await db
    .select({
      id: session.id,
      expiresAt: session.expiresAt,
      createdAt: session.createdAt,
      ipAddress: session.ipAddress,
      userAgent: session.userAgent,
    })
    .from(session)
    .where(eq(session.userId, accountId))
    .orderBy(session.createdAt)

  const [pilotAccountRow] = await db
    .select()
    .from(pilotAccounts)
    .where(eq(pilotAccounts.accountId, accountId))
    .limit(1)
  const pilotPaymentRows = await db
    .select()
    .from(pilotPayments)
    .where(eq(pilotPayments.accountId, accountId))
    .orderBy(pilotPayments.paidAt)
  const supportRows = await db
    .select()
    .from(supportLog)
    .where(eq(supportLog.accountId, accountId))
    .orderBy(supportLog.happenedAt)

  const runRows =
    deviceIds.length > 0
      ? await db
          .select()
          .from(runs)
          .where(inArray(runs.deviceId, deviceIds))
          .orderBy(runs.startedAt)
      : []
  const logRows =
    runRows.length > 0
      ? await db
          .select()
          .from(stepLogs)
          .where(
            inArray(
              stepLogs.runId,
              runRows.map((row) => row.id),
            ),
          )
          .orderBy(stepLogs.runId, stepLogs.seq)
      : []
  const logsByRun = new Map<string, unknown[]>()
  for (const row of logRows) {
    const list = logsByRun.get(row.runId) ?? []
    list.push(row)
    logsByRun.set(row.runId, list)
  }

  // --- chunks (concatenate to one valid JSON document) ----------------------
  const about: ExportAbout = {
    kind: 'bwa-account-export',
    generatedAt: now.toISOString(),
    schema: {
      about: 'This header: the export kind, when it was generated (UTC), and these descriptions.',
      account: 'Your account identity: id, email, name, creation time.',
      settings: 'Your account settings (the stored row, or the product defaults when you never changed them).',
      devices: 'The computers you paired, with status and presence metadata. Device token hashes are intentionally omitted.',
      workflows:
        'Every workflow you backed up (including deleted ones, flagged with deletedAt) and ALL of its stored versions — each version is the verbatim document envelope the server stores: doc (the workflow document), testCases, and an active marker.',
      emailLog:
        'Every notification email we sent (or tried to send) to your address: when, what kind, the subject, and whether delivery succeeded.',
      schedules:
        'The schedule state your devices registered: each registration (the trigger JSON, its workflow version, a withdrawal marker when it no longer owns the schedule), the expected runs computed from them, and the per-device workflow approvals.',
      sessions: 'Every browser session on your account: when it was created, when it expires, and the IP address and user agent it came from. Session tokens are intentionally omitted.',
      pilot:
        'The pilot-program records about you, entered by us: the pilot row (price group, converted price, deposit, start/end, note), every payment entry (append-only; corrections are negative entries), and the support-time log with its notes.',
      runs: 'Every run result of your devices, oldest first, each with its per-step logs (checks results and metadata only — never page content).',
    },
  }
  yield `{"about":${JSON.stringify(about)},`

  const account = { id: userRow.id, email: userRow.email, name: userRow.name, createdAt: userRow.createdAt }
  yield `"account":${JSON.stringify(account)},`

  const settings = { offlineAlertAfterDays: settingsRow?.offlineAlertAfterDays ?? DEFAULT_OFFLINE_ALERT_DAYS }
  yield `"settings":${JSON.stringify(settings)},`

  const deviceList = deviceRows.map((row) => ({
    id: row.id,
    name: row.name,
    status: row.status,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    removedAt: row.removedAt,
    offlineNotifiedPeriodId: row.offlineNotifiedPeriodId,
  }))
  yield `"devices":${JSON.stringify(deviceList)},`

  const versionsByWorkflow = new Map<string, Array<{ version: number; doc: unknown; importedAt: Date }>>()
  for (const row of versionRows) {
    const list = versionsByWorkflow.get(row.workflowId) ?? []
    list.push({ version: row.version, doc: row.doc, importedAt: row.importedAt })
    versionsByWorkflow.set(row.workflowId, list)
  }
  const workflowList = workflowRows.map((row) => ({
    clientId: row.clientId,
    name: row.name,
    deletedAt: row.deletedAt,
    versions: (versionsByWorkflow.get(row.id) ?? []).map((version) => ({
      version: version.version,
      // The stored envelope, verbatim: { doc, testCases, active? }.
      envelope: version.doc,
      importedAt: version.importedAt,
    })),
  }))
  yield `"workflows":${JSON.stringify(workflowList)},`

  // Email log: chunked per row — a long account's notice history is unbounded.
  yield `"emailLog":[`
  for (const [index, row] of emailRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

  const schedules = {
    registrations: registrationRows,
    approvals: approvalRows,
  }
  yield `"schedules":{"registrations":${JSON.stringify(schedules.registrations)},"approvals":${JSON.stringify(schedules.approvals)},"expectedRuns":[`
  for (const [index, row] of expectedRunRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `]},`

  yield `"sessions":${JSON.stringify(sessionRows)},`

  const pilot = {
    account: pilotAccountRow ?? null,
    payments: pilotPaymentRows,
    support: supportRows,
  }
  yield `"pilot":${JSON.stringify(pilot)},`

  // Runs: chunked per row so a long history never materialises as one string.
  yield `"runs":[`
  for (const [index, run] of runRows.entries()) {
    const chunk = {
      ...run,
      stepLogs: logsByRun.get(run.id) ?? [],
    }
    yield `${index > 0 ? ',' : ''}${JSON.stringify(chunk)}`
  }
  // Runs are the final section: close the array and the document object.
  yield ']}'
}
