import { eq, inArray } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  accountSettings,
  aiUsage,
  connectorDrafts,
  deviceWorkflowApprovals,
  devices,
  emailLog,
  expectedRuns,
  parseVersionProvenance,
  pilotAccounts,
  pilotPayments,
  runChangeLines,
  runFlags,
  runs,
  scheduleRegistrations,
  session,
  sharedRecordings,
  stepLogs,
  subscriptions,
  supportLog,
  user,
  workflowAudit,
  workflowVersions,
  workflows,
  type VersionProvenanceJson,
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
 *   backup stores. Each workflow also carries its per-version `provenance`
 *   map (add-launch-metrics, task 1.2 — the same map the backup restore
 *   returns; absent when no version has one, i.e. for legacy rows).
 * - `emailLog`: every product email the backend sent (or tried to send) to
 *   the account — recipient address, kind, subject, delivery outcome.
 * - `schedules`: the device-held schedule state the backend mirrors — the
 *   schedule registrations (trigger JSON verbatim), the expected runs
 *   computed from them (chunked per row), and the per-device workflow
 *   approvals.
 * - `sessions`: every Better Auth session row WITHOUT its token (auth
 *   material, like device token hashes) — sign-in times, IP addresses and
 *   user agents are personal data the access request must be able to see.
 * - `subscription` (add-billing): the account's subscriptions row as plain
 *   row data — provider, status, period end, price group and the provider
 *   ids. The `billing_events` webhook feed is deliberately NOT exported:
 *   its rows are the provider's raw payloads (audit material), not data
 *   the user authored or chose to send.
 * - `pilot`: the operator-entered pilot records — the pilot account row
 *   (price group, deposit, free-text note), the append-only payment entries
 *   and the support-minute log (free-text notes).
 * - `watchChanges` (add-watch-workflows): the transient Watch change
 *   summaries — new-item counts, baseline markers, and the changed lines a
 *   workflow with `includeChanges` chose to send. Held only until each
 *   notice email is accepted (at most 72 h), so usually empty.
 * - `runFlags` (add-ratings-and-autonomy): the web-app "this run was wrong"
 *   marks — which run, when, the user's free-text reason and whether the
 *   device has acknowledged the flag yet.
 * - `workflowAudit` (harden-for-public-launch, task 1.2): the server-side
 *   workflow change history the web History tab shows — event, version,
 *   actor and time per entry, never document content.
 * - `aiUsage` (add-hosted-ai-drafting): the hosted-AI cost ledger — per
 *   call the workflow, purpose, vendor, model, token counts and cost. No
 *   prompt or answer text exists in the table, so this section is usage
 *   metadata only.
 * - `sharedRecordings` (add-chat-connector): the masked recordings the user
 *   explicitly shared with their chat app — the ONLY content-bearing table
 *   on the server (privacy spec: "Account export MUST include shared
 *   recordings"). Short-lived by design, so usually empty; `deletedAt`
 *   marks a recording inside its ack+1h fix window (the sweep hard-deletes
 *   past it).
 * - `connectorDrafts` (add-chat-connector): the chat-submitted workflow
 *   documents awaiting (or past) device pickup — the raw jsonb, verbatim.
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
            provenance: workflowVersions.provenance,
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

  // Watch change lines (add-watch-workflows): account-scoped like the email
  // log, so a direct read. The rows are TRANSIENT — deleted once each notice
  // email is accepted and swept at their 72-hour expiry — so an export
  // usually finds this section empty; the lines are personal data the user
  // chose to send, so whatever the backend still holds appears here.
  const changeLineRows = await db
    .select()
    .from(runChangeLines)
    .where(eq(runChangeLines.accountId, accountId))
    .orderBy(runChangeLines.createdAt)

  // Run flags (add-ratings-and-autonomy): the web-app "this run was wrong"
  // marks, scoped via the account's devices (a flag rides its run's device —
  // the same edge the runs section below uses).
  const runFlagRows =
    deviceIds.length > 0
      ? await db
          .select()
          .from(runFlags)
          .where(inArray(runFlags.deviceId, deviceIds))
          .orderBy(runFlags.createdAt)
      : []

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

  // The subscription row (add-billing): plain row data — it is the user's
  // own record of what they bought and when their period ends. The provider
  // ids and price group ride along; card data and invoices live with the
  // merchant of record (design decision 1) and never existed here. The
  // billing_events feed (raw provider payloads) is audit material, not the
  // user's data — deliberately not exported.
  const [subscriptionRow] = await db
    .select({
      id: subscriptions.id,
      provider: subscriptions.provider,
      providerCustomerId: subscriptions.providerCustomerId,
      providerSubscriptionId: subscriptions.providerSubscriptionId,
      status: subscriptions.status,
      currentPeriodEnd: subscriptions.currentPeriodEnd,
      pastSince: subscriptions.pastSince,
      canceledAt: subscriptions.canceledAt,
      priceGroup: subscriptions.priceGroup,
      backupLapsedAt: subscriptions.backupLapsedAt,
      createdAt: subscriptions.createdAt,
      updatedAt: subscriptions.updatedAt,
    })
    .from(subscriptions)
    .where(eq(subscriptions.accountId, accountId))
    .limit(1)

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

  // The hosted-AI cost ledger (add-hosted-ai-drafting): the account's own
  // usage record — per call the workflow, the purpose, the vendor, the
  // model, the token counts and the computed cost. NO content exists to
  // export: the table holds no prompt or answer text (pinned by the
  // redaction test), so this section is metadata only.
  const aiUsageRows = await db
    .select()
    .from(aiUsage)
    .where(eq(aiUsage.accountId, accountId))
    .orderBy(aiUsage.createdAt)

  // The workflow audit log (harden-for-public-launch task 1.2): the
  // server-side change history the web History tab shows, included here
  // because it is data we hold ABOUT the account's actions. Metadata only —
  // the table never carries document content.
  const workflowAuditRows = await db
    .select()
    .from(workflowAudit)
    .where(eq(workflowAudit.accountId, accountId))
    .orderBy(workflowAudit.at)

  // Shared recordings (add-chat-connector): the masked route-D payloads the
  // user chose to share with their chat app — the privacy spec's "Account
  // export MUST include shared recordings". Selected with the exact column
  // list the section documents (id, workflowClientId, name, text, createdAt,
  // deletedAt): the internal workflow-row id is meaningless without the
  // device's client id, which is what is exported.
  const sharedRecordingRows = await db
    .select({
      id: sharedRecordings.id,
      workflowClientId: sharedRecordings.workflowClientId,
      name: sharedRecordings.name,
      text: sharedRecordings.text,
      createdAt: sharedRecordings.createdAt,
      deletedAt: sharedRecordings.deletedAt,
    })
    .from(sharedRecordings)
    .where(eq(sharedRecordings.accountId, accountId))
    .orderBy(sharedRecordings.createdAt)

  // Connector drafts (add-chat-connector): the chat-submitted workflow
  // documents awaiting device pickup — the raw jsonb, verbatim, exactly what
  // the device's pull endpoint would hand out (the device re-validates it;
  // here it is the user's own data, returned to its owner).
  const connectorDraftRows = await db
    .select({
      id: connectorDrafts.id,
      recordingId: connectorDrafts.recordingId,
      workflowClientId: connectorDrafts.workflowClientId,
      document: connectorDrafts.document,
      createdAt: connectorDrafts.createdAt,
    })
    .from(connectorDrafts)
    .where(eq(connectorDrafts.accountId, accountId))
    .orderBy(connectorDrafts.createdAt)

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
        'Every workflow you backed up (including deleted ones, flagged with deletedAt) and ALL of its stored versions — each version is the verbatim document envelope the server stores: doc (the workflow document), testCases, and an active marker. Each workflow also lists the provenance recorded per version (where it came from: recording, AI draft, repair, import, sample or restore) when the server holds one.',
      emailLog:
        'Every notification email we sent (or tried to send) to your address: when, what kind, the subject, and whether delivery succeeded.',
      schedules:
        'The schedule state your devices registered: each registration (the trigger JSON, its workflow version, a withdrawal marker when it no longer owns the schedule), the expected runs computed from them, and the per-device workflow approvals.',
      sessions: 'Every browser session on your account: when it was created, when it expires, and the IP address and user agent it came from. Session tokens are intentionally omitted.',
      subscription:
        'Your subscription as we hold it: provider, status, when the current period ends, the price group and the ids the provider knows you by. The raw payment-provider records (cards, invoices) stay with the provider.',
      pilot:
        'The pilot-program records about you, entered by us: the pilot row (price group, converted price, deposit, start/end, note), every payment entry (append-only; corrections are negative entries), and the support-time log with its notes.',
      runs: 'Every run result of your devices, oldest first, each with its per-step logs (checks results and metadata only — never page content).',
      runFlags:
        'The runs you flagged as wrong from the web app: which run, when, your optional free-text reason, and whether your computer has acknowledged the flag yet.',
      workflowAudit:
        'The server-side history of changes to your backed-up workflows, newest last: a version backed up or restored (fetched for import by one of your computers), an approval reported by a computer, a schedule that moved between computers, a workflow deleted. Each entry names the actor (a device id, the web session or a connector client) and the time — never any workflow content.',
      aiUsage:
        'Your hosted-AI usage ledger: per drafting/repair call the workflow, the purpose, the vendor, the model, the token counts and the computed cost. No conversation text exists in this data — the ledger holds usage metadata only.',
      watchChanges:
        'The change summaries your Watch workflows sent with their notices: the count of new items, the baseline marker, and — only when a workflow had changed lines turned on — the lines themselves. These are held only until each notice email is sent (at most 72 hours), so this section is normally empty.',
      sharedRecordings:
        'The recordings you shared with your connected chat app for drafting: the masked text you previewed and approved (exactly what the chat app can read), plus the workflow it belongs to and when. Short-lived — deleted within about an hour of your computer acknowledging the draft, when you delete it, or after 30 days — so this section is normally small or empty; a deletedAt timestamp means the recording is in its final grace window.',
      connectorDrafts:
        'The workflow drafts your chat app submitted: the raw document, the recording it drafted from, and when. They are deleted once your computer acknowledges them (picked up, or discarded with a reason) or after 30 days.',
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
  // Per-workflow provenance map (add-launch-metrics, task 1.2): the SAME
  // shape the sync backup restore returns — decimal version string →
  // provenance, entries ONLY for versions whose stored value parses (null
  // rows read as absent). A data export must show the account the metadata
  // held next to its backed-up versions, so whatever the backend stores
  // appears here too.
  const provenanceByWorkflow = new Map<string, Record<string, VersionProvenanceJson>>()
  for (const row of versionRows) {
    const list = versionsByWorkflow.get(row.workflowId) ?? []
    list.push({ version: row.version, doc: row.doc, importedAt: row.importedAt })
    versionsByWorkflow.set(row.workflowId, list)
    if (row.provenance == null) continue
    const provenance = parseVersionProvenance(row.provenance)
    if (provenance === null) continue
    const map = provenanceByWorkflow.get(row.workflowId) ?? {}
    map[`${row.version}`] = provenance
    provenanceByWorkflow.set(row.workflowId, map)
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
    // Absent when no version of the workflow carries provenance (legacy rows).
    ...(Object.keys(provenanceByWorkflow.get(row.id) ?? {}).length > 0
      ? { provenance: provenanceByWorkflow.get(row.id) }
      : {}),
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

  // Subscription (add-billing): one plain row, or null when the account
  // never subscribed.
  yield `"subscription":${JSON.stringify(subscriptionRow ?? null)},`

  const pilot = {
    account: pilotAccountRow ?? null,
    payments: pilotPaymentRows,
    support: supportRows,
  }
  yield `"pilot":${JSON.stringify(pilot)},`

  // Watch change lines (add-watch-workflows): chunked per row — the lines
  // are free text and an account with `includeChanges` on could carry many.
  yield `"watchChanges":[`
  for (const [index, row] of changeLineRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

  // Run flags (add-ratings-and-autonomy): chunked per row like the runs they
  // name — one free-text reason per flag, oldest first.
  yield `"runFlags":[`
  for (const [index, row] of runFlagRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

  // Workflow audit (harden-for-public-launch): chunked per row — an active
  // account can accumulate years of change entries.
  yield `"workflowAudit":[`
  for (const [index, row] of workflowAuditRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

  // Hosted-AI usage (add-hosted-ai-drafting): chunked per row — usage
  // metadata only (the table has no content columns to export).
  yield `"aiUsage":[`
  for (const [index, row] of aiUsageRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

  // Shared recordings (add-chat-connector): chunked per row — `text` is the
  // content-bearing column (the only one in the whole document), so a full
  // account must never materialise this section as one string.
  yield `"sharedRecordings":[`
  for (const [index, row] of sharedRecordingRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

  // Connector drafts (add-chat-connector): chunked per row like the
  // recordings they reference, oldest first.
  yield `"connectorDrafts":[`
  for (const [index, row] of connectorDraftRows.entries()) {
    yield `${index > 0 ? ',' : ''}${JSON.stringify(row)}`
  }
  yield `],`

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
