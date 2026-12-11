import { and, eq, inArray, isNull, max, notInArray } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import {
  deviceWorkflowApprovals,
  devices,
  parseVersionProvenance,
  scheduleRegistrations,
  workflowVersions,
  workflows,
  type VersionProvenanceJson,
} from '../db/schema.js'
import { markTrialUsedOnGuidedApproval } from '../ai/trial.js'
import { httpError } from '../routes/helpers.js'
import type { SyncBackupBody } from '../routes/schemas.js'
import { writeAuditEntries, type WorkflowAuditEntry } from './audit.js'

/**
 * Account workflow backup (task 9.4) — POST/GET for /api/v1/sync/backup.
 *
 * Semantics (documented for the extension + web-app waves):
 *
 * - POST is a FULL-STATE replace at the ACCOUNT level: every submitted
 *   workflow is upserted by (accountId, clientId) with ALL of its versions
 *   (rows whose version is absent from the payload are deleted), the calling
 *   DEVICE's approvals are stored device-scoped, and workflows of the account
 *   that the payload does NOT mention are soft-deleted (`deletedAt = now`,
 *   their version history stays auditable). A workflow reappearing in a later
 *   payload is revived (`deletedAt` cleared).
 * - Versions store an ENVELOPE as the jsonb `doc`: `{ doc, testCases }` plus
 *   an `active: true` marker on the payload's activeVersion row. The schema is
 *   FROZEN (no testCases / activeVersion columns), so the envelope is where
 *   the workflow-level test cases and the device-reported active version
 *   survive the round trip. The inner `doc` is stored VERBATIM — the device is
 *   the source of truth for workflow documents, so the backend does not
 *   re-validate their shape (contract drift belongs to the device, same
 *   reasoning as the verbatim `trigger` on schedule registrations).
 * - ADDITIVE (add-ratings-and-autonomy, server side of task 5.1): the
 *   workflow's run ratings and its autonomy level ride the SAME frozen
 *   envelope as testCases — `ratings` (shape-validated by
 *   backupRatingEntrySchema, ≤ 200 per workflow) and `autonomy` (level
 *   restricted to 0/2/3) are copied onto every version envelope of the
 *   workflow exactly like testCases, and GET returns the ACTIVE version's
 *   copy (the fallback for legacy rows: `ratings: []`, `autonomy` absent).
 *   No new columns, no new tables — older payloads (without the fields) and
 *   older rows (without them in the envelope) both keep working, and the
 *   whole workflow-level state still round-trips inside the one jsonb the
 *   schema already had.
 * - ADDITIVE (add-launch-metrics, task 1.2): each backup item may carry a
 *   `provenance` map — decimal version string →
 *   `{ source, route?, autoApplied? }` (see VersionProvenanceJson) — stored
 *   on the workflow_versions ROW (jsonb column), never inside the document
 *   or the envelope: provenance cannot affect validation, the diff or
 *   approval. Validation is DEFENSIVE: a malformed value (wrong source,
 *   non-object, wrong route/autoApplied) stores null for that version — a
 *   metrics field never fails a push — and a version without an entry keeps
 *   null. The column follows the row's full-state replace (like `doc` and
 *   `importedAt`): the device owns write-once-at-creation semantics and
 *   re-sends its full state, so the server stores whatever valid value the
 *   current payload carries. A version deleted from the payload loses its
 *   provenance with its row. GET returns the map per workflow with entries
 *   ONLY for versions whose stored provenance is non-null (legacy rows read
 *   as absent; the restoring device falls back to source 'restore'), and the
 *   whole map is absent when no version has one — payloads WITHOUT the map
 *   remain fully valid, and a restore response is still POSTable unchanged.
 * - Approvals stay DEVICE-scoped: a second device's approvals are never
 *   touched. GET aggregates them across the account's devices per version
 *   (latest `approvedAt` wins) and returns them as METADATA ONLY — the
 *   restoring device decides approval; restored versions arrive unapproved on
 *   the new device.
 * - GET additionally returns `scheduleOwnerByWorkflow` (design decision 8 of
 *   harden-run-correctness): per workflow that has a LIVE schedule
 *   registration, the owning device's id + name — the data the approval
 *   screen needs to say "This workflow is scheduled on <device>; approving
 *   moves it here". Workflows without a live schedule are ABSENT from the
 *   map (never an error, never a null entry). The `workflows` array itself
 *   keeps the exact POSTable item shape — a restore response is still POSTed
 *   back as `{ workflows: response.workflows }` unchanged; the owner map is a
 *   read-only sibling keyed by the same clientIds.
 * - GET mirrors the POST wire shape (minus envelope internals), so a restore
 *   response can be POSTed back unchanged: `{ clientId, name, activeVersion,
 *   versions: { v: doc }, approvals: { v: { approvedAt } }, testCases }` plus
 *   the optional `provenance` map (see the add-launch-metrics bullet above).
 * - AUDIT (change harden-for-public-launch, task 1.1): the POST writes
 *   `workflow_audit` entries in the SAME transaction as the changes —
 *   `version-backed-up` per NEW version, `version-approved-on-device` per
 *   new/changed approval report (actor: the calling device),
 *   `workflow-deleted` per soft-deleted workflow. GET does no writes; the
 *   restore route writes the `version-restored` entries (see
 *   `workflowIdByClientId` below).
 * - GET additionally returns `workflowIdByClientId` (harden-for-public-launch
 *   task 1.2): clientId → server workflow id for the returned rows — the
 *   restore route's key for writing its `version-restored` audit entries. A
 *   read-only sibling map like `scheduleOwnerByWorkflow`; never POSTed back
 *   (POST-back stays `{ workflows: response.workflows }`).
 */

/** Storage envelope written into workflow_versions.doc (see module doc). */
interface VersionEnvelope {
  doc: unknown
  testCases: unknown[]
  /** add-ratings-and-autonomy: the workflow's run ratings (≤ 200, schema-validated on POST). */
  ratings: unknown[]
  /** add-ratings-and-autonomy: the earned autonomy level; absent on legacy rows. */
  autonomy?: { level: number }
  active?: true
}

/**
 * One entry of the backup GET's `scheduleOwnerByWorkflow` map (pinned wire
 * shape, harden-run-correctness design decision 8 — the extension's approval
 * screen consumes this EXACTLY):
 *
 * ```json
 * "scheduleOwnerByWorkflow": {
 *   "wf-1": { "deviceId": "<uuid>", "deviceName": "Browser extension" }
 * }
 * ```
 *
 * Keyed by the workflow's device-local clientId (the same key the `workflows`
 * array uses). Present only while some device owns the workflow's schedule —
 * the account's single live registration; absent otherwise.
 */
export interface ScheduleOwnerRef {
  deviceId: string
  deviceName: string
}

function isVersionKey(key: string): boolean {
  return /^\d+$/.test(key) && Number.parseInt(key, 10) >= 1
}

/** One backup workflow item as the wire carries it (POST body / GET response). */
export interface BackupWorkflowItem {
  clientId: string
  name: string
  activeVersion: number | null
  versions: Record<string, unknown>
  approvals: Record<string, { approvedAt: string }>
  testCases: unknown[]
  /** add-ratings-and-autonomy: defaults to [] for legacy rows/payloads. */
  ratings: unknown[]
  /** add-ratings-and-autonomy: absent when the workflow never reported a level. */
  autonomy?: { level: number }
  /**
   * add-launch-metrics (task 1.2): decimal version string → provenance, present
   * only when at least one version has non-null stored provenance (legacy rows
   * read as absent; the device falls back to source 'restore' for those).
   */
  provenance?: Record<string, VersionProvenanceJson>
}

export interface ReplaceBackupOptions {
  accountId: string
  /** The calling device — approvals are stored (and replaced) for it only. */
  deviceId: string
  workflows: SyncBackupBody['workflows']
  now?: Date
}

export interface ReplaceBackupResult {
  /** Workflows in the payload (upserted). */
  stored: number
  /** Account workflows absent from the payload, now soft-deleted. */
  deleted: number
}

/**
 * Full-state backup replace. One transaction: a half-written backup would
 * break the "restore = last POST" promise. Duplicate clientIds in one payload
 * are processed in order (last write wins) — upserts make that harmless.
 */
export async function replaceAccountBackup(db: Db, opts: ReplaceBackupOptions): Promise<ReplaceBackupResult> {
  const now = opts.now ?? new Date()

  // Version + approval keys are decimal strings; anything else is contract drift.
  for (const item of opts.workflows) {
    for (const key of Object.keys(item.versions)) {
      if (!isVersionKey(key)) {
        throw httpError(400, 'validation-error', {
          issues: [{ path: `workflows.${item.clientId}.versions`, message: `version key "${key}" must be a decimal string` }],
        })
      }
    }
    for (const key of Object.keys(item.approvals)) {
      if (!isVersionKey(key)) {
        throw httpError(400, 'validation-error', {
          issues: [{ path: `workflows.${item.clientId}.approvals`, message: `approval key "${key}" must be a decimal string` }],
        })
      }
    }
  }

  const result: ReplaceBackupResult = { stored: 0, deleted: 0 }

  await db.transaction(async (tx) => {
    const handledIds: string[] = []
    // Audit entries accumulated across the whole payload (task 1.1) and
    // written ONCE, in this same transaction, before it commits.
    const auditEntriesRef: WorkflowAuditEntry[] = []

    for (const item of opts.workflows) {
      // Upsert the workflow row (revive a soft-deleted clientId — the device
      // still has this workflow, so it is clearly alive).
      const [workflow] = await tx
        .insert(workflows)
        .values({ accountId: opts.accountId, clientId: item.clientId, name: item.name, deletedAt: null })
        .onConflictDoUpdate({
          target: [workflows.accountId, workflows.clientId],
          set: { name: item.name, deletedAt: null },
        })
        .returning({ id: workflows.id })
      const workflowId = workflow!.id
      handledIds.push(workflowId)
      result.stored += 1

      // Audit (task 1.1): which of the payload's versions are NEW here —
      // only they are changes, and only they get a `version-backed-up` entry
      // (a full-state re-push of unchanged versions must not flood the
      // history). Read BEFORE the replace below.
      const auditEntries: WorkflowAuditEntry[] = []
      const storedVersions = await tx
        .select({ version: workflowVersions.version })
        .from(workflowVersions)
        .where(eq(workflowVersions.workflowId, workflowId))
      const storedVersionSet = new Set(storedVersions.map((row) => row.version))
      for (const key of Object.keys(item.versions)) {
        const version = Number.parseInt(key, 10)
        if (storedVersionSet.has(version)) continue
        auditEntries.push({
          accountId: opts.accountId,
          workflowId,
          event: 'version-backed-up',
          version,
          actorKind: 'device',
          actorId: opts.deviceId,
        })
      }

      // Audit (task 1.1): which of the payload's approvals are NEW or
      // CHANGED for this device — a reported approval the server has not
      // seen (or saw at a different instant) gets a
      // `version-approved-on-device` entry. Read BEFORE the replace below.
      const storedApprovals = await tx
        .select({ version: deviceWorkflowApprovals.version, approvedAt: deviceWorkflowApprovals.approvedAt })
        .from(deviceWorkflowApprovals)
        .where(
          and(
            eq(deviceWorkflowApprovals.deviceId, opts.deviceId),
            eq(deviceWorkflowApprovals.workflowId, workflowId),
          ),
        )
      const storedApprovalAt = new Map(storedApprovals.map((row) => [row.version, row.approvedAt.getTime()]))

      // Replace versions: drop rows the payload no longer carries, upsert the
      // rest with the envelope (doc verbatim + testCases + active marker).
      // Provenance (add-launch-metrics) rides the row, NOT the envelope:
      // parsed per version key, defensively — a missing/malformed entry
      // stores null and the push never fails over the metrics field. The
      // upsert overwrites the column with what THIS payload carries, exactly
      // like `doc` and `importedAt` (full-state replace; write-once is the
      // device's job — it re-sends its full state, provenance included).
      const versionNumbers = Object.keys(item.versions).map((key) => Number.parseInt(key, 10))
      await tx
        .delete(workflowVersions)
        .where(
          and(
            eq(workflowVersions.workflowId, workflowId),
            versionNumbers.length > 0
              ? notInArray(workflowVersions.version, versionNumbers)
              : undefined,
          ),
        )
      for (const [key, doc] of Object.entries(item.versions)) {
        const version = Number.parseInt(key, 10)
        const envelope: VersionEnvelope = {
          doc,
          testCases: item.testCases,
          ratings: item.ratings,
          ...(item.autonomy !== undefined ? { autonomy: item.autonomy } : {}),
        }
        if (item.activeVersion !== null && item.activeVersion === version) {
          envelope.active = true
        }
        // Keys that are not decimal version strings cannot name a stored
        // version — ignored, not rejected (defensive, like the values).
        const provenance = parseVersionProvenance(item.provenance?.[`${version}`])
        await tx
          .insert(workflowVersions)
          .values({ workflowId, version, doc: envelope, importedAt: now, provenance })
          .onConflictDoUpdate({
            target: [workflowVersions.workflowId, workflowVersions.version],
            set: { doc: envelope, importedAt: now, provenance },
          })
      }

      // Replace THIS DEVICE's approvals for the workflow: rows for versions
      // the payload no longer approves are dropped, the rest upserted. Only
      // approvals whose version exists in the payload are stored — an
      // approval without its version is nonsense.
      const approvalVersions = Object.keys(item.approvals)
        .map((key) => Number.parseInt(key, 10))
        .filter((version) => item.versions[`${version}`] !== undefined)
      await tx
        .delete(deviceWorkflowApprovals)
        .where(
          and(
            eq(deviceWorkflowApprovals.deviceId, opts.deviceId),
            eq(deviceWorkflowApprovals.workflowId, workflowId),
            approvalVersions.length > 0
              ? notInArray(deviceWorkflowApprovals.version, approvalVersions)
              : undefined,
          ),
        )
      for (const [key, approval] of Object.entries(item.approvals)) {
        const version = Number.parseInt(key, 10)
        if (item.versions[`${version}`] === undefined) continue
        const approvedAtMs = new Date(approval.approvedAt).getTime()
        if (storedApprovalAt.get(version) === approvedAtMs) continue // unchanged report — no event
        auditEntries.push({
          accountId: opts.accountId,
          workflowId,
          event: 'version-approved-on-device',
          version,
          actorKind: 'device',
          actorId: opts.deviceId,
        })
        await tx
          .insert(deviceWorkflowApprovals)
          .values({
            deviceId: opts.deviceId,
            workflowId,
            version,
            approvedAt: new Date(approvedAtMs),
          })
          .onConflictDoUpdate({
            target: [
              deviceWorkflowApprovals.deviceId,
              deviceWorkflowApprovals.workflowId,
              deviceWorkflowApprovals.version,
            ],
            set: { approvedAt: new Date(approvedAtMs) },
          })
        // add-guided-builder task 5.3: the first reported approval of a
        // guided, hosted-AI version USES the account's hosted trial up
        // (state 'used' + this workflow's id). Runs in THIS transaction,
        // after the approval lands; idempotent under duplicate approvals —
        // the unchanged-report skip above and the not-already-'used' guard
        // inside both no-op (a full-state re-push must never move the
        // stored trial workflow id). Detection is defensive (house parsing
        // style): the version doc's categorical `buildMode` field + the
        // version's provenance (source 'ai', route 'hosted') — a missing or
        // malformed value simply means "not a trial build", never an error.
        await markTrialUsedOnGuidedApproval(tx, {
          accountId: opts.accountId,
          workflowId,
          doc: item.versions[`${version}`],
          provenance: parseVersionProvenance(item.provenance?.[`${version}`]),
          now,
        })
      }

      // The device's own audit entries join the shared batch written once at
      // the end of the transaction (below) — same tx as the changes.
      auditEntriesRef.push(...auditEntries)
    }

    // Full-state: account workflows the payload does not mention are
    // soft-deleted (first deletion timestamp wins; already-deleted rows stay).
    // Audit (task 1.1): one `workflow-deleted` entry per workflow this push
    // deleted — the pushing device dropped them from its full state, so it
    // is the change's actor.
    let deletedRows: Array<{ id: string }> = []
    if (handledIds.length > 0) {
      deletedRows = await tx
        .update(workflows)
        .set({ deletedAt: now })
        .where(
          and(
            eq(workflows.accountId, opts.accountId),
            isNull(workflows.deletedAt),
            notInArray(workflows.id, handledIds),
          ),
        )
        .returning({ id: workflows.id })
      result.deleted = deletedRows.length
    } else {
      deletedRows = await tx
        .update(workflows)
        .set({ deletedAt: now })
        .where(and(eq(workflows.accountId, opts.accountId), isNull(workflows.deletedAt)))
        .returning({ id: workflows.id })
      result.deleted = deletedRows.length
    }
    for (const row of deletedRows) {
      auditEntriesRef.push({
        accountId: opts.accountId,
        workflowId: row.id,
        event: 'workflow-deleted',
        actorKind: 'device',
        actorId: opts.deviceId,
      })
    }

    // Every audit entry lands in the SAME transaction as the changes it
    // describes — a rolled-back backup leaves no entries behind.
    await writeAuditEntries(tx, auditEntriesRef, now)
  })

  return result
}

export interface GetBackupOptions {
  accountId: string
}

/**
 * The account's restore payload: every live (non-deleted) workflow with all
 * versions, test cases and aggregated approval metadata, plus the schedule
 * owner map (see `ScheduleOwnerRef`) and `workflowIdByClientId` — the
 * clientId → server-id map the restore route writes its `version-restored`
 * audit entries against (harden-for-public-launch task 1.2). The `workflows`
 * array shape mirrors the
 * POST body so a restore response can be backed up again unchanged.
 */
export async function getAccountBackup(db: Db, opts: GetBackupOptions): Promise<{
  workflows: BackupWorkflowItem[]
  scheduleOwnerByWorkflow: Record<string, ScheduleOwnerRef>
  /** clientId → server workflow id, for the restore route's audit entries. */
  workflowIdByClientId: Record<string, string>
}> {
  const workflowRows = await db
    .select({ id: workflows.id, clientId: workflows.clientId, name: workflows.name })
    .from(workflows)
    .where(and(eq(workflows.accountId, opts.accountId), isNull(workflows.deletedAt)))
    .orderBy(workflows.clientId)

  if (workflowRows.length === 0) return { workflows: [], scheduleOwnerByWorkflow: {}, workflowIdByClientId: {} }
  const workflowIds = workflowRows.map((row) => row.id)

  const versionRows = await db
    .select({
      workflowId: workflowVersions.workflowId,
      version: workflowVersions.version,
      doc: workflowVersions.doc,
      provenance: workflowVersions.provenance,
    })
    .from(workflowVersions)
    .where(inArray(workflowVersions.workflowId, workflowIds))
    .orderBy(workflowVersions.version)

  // Approval metadata: latest approvedAt per (workflow, version) across ALL of
  // the account's devices. Metadata only — the restoring device decides.
  const approvalRows = await db
    .select({
      workflowId: deviceWorkflowApprovals.workflowId,
      version: deviceWorkflowApprovals.version,
      approvedAt: max(deviceWorkflowApprovals.approvedAt),
    })
    .from(deviceWorkflowApprovals)
    .innerJoin(workflows, eq(workflows.id, deviceWorkflowApprovals.workflowId))
    .where(eq(workflows.accountId, opts.accountId))
    .groupBy(deviceWorkflowApprovals.workflowId, deviceWorkflowApprovals.version)

  const approvalsByWorkflow = new Map<string, Record<string, { approvedAt: string }>>()
  for (const row of approvalRows) {
    // max() over a NOT NULL column within GROUP BY is never null in practice;
    // coerce defensively (max comes back through raw SQL).
    if (row.approvedAt == null) continue
    const map = approvalsByWorkflow.get(row.workflowId) ?? {}
    map[`${row.version}`] = { approvedAt: new Date(row.approvedAt).toISOString() }
    approvalsByWorkflow.set(row.workflowId, map)
  }

  const versionsByWorkflow = new Map<string, Map<number, VersionEnvelope>>()
  for (const row of versionRows) {
    const map = versionsByWorkflow.get(row.workflowId) ?? new Map<number, VersionEnvelope>()
    // Defensive unwrap: a row that is not the envelope shape is treated as a
    // bare doc with no test cases and no ratings (keeps GET honest if storage
    // ever changes). Legacy rows (pre-ratings/autonomy) unwrap with the
    // ratings default [] and autonomy absent.
    const value = row.doc as VersionEnvelope | null
    const envelope: VersionEnvelope =
      value !== null && typeof value === 'object' && 'doc' in value
        ? {
            doc: value.doc,
            testCases: Array.isArray(value.testCases) ? value.testCases : [],
            ratings: Array.isArray(value.ratings) ? value.ratings : [],
            ...(value.autonomy !== undefined && value.autonomy !== null ? { autonomy: value.autonomy } : {}),
            ...(value.active === true ? { active: true } : {}),
          }
        : { doc: value, testCases: [], ratings: [] }
    map.set(row.version, envelope)
    versionsByWorkflow.set(row.workflowId, map)
  }

  // Provenance (add-launch-metrics, task 1.2): per workflow, decimal version
  // string → stored provenance. Entries ONLY for versions whose stored value
  // parses (null rows and hand-edited garbage read as absent — the restoring
  // device falls back to source 'restore' for those); a workflow with no
  // entries gets NO map at all, so legacy rows round-trip exactly as before.
  const provenanceByWorkflow = new Map<string, Record<string, VersionProvenanceJson>>()
  for (const row of versionRows) {
    if (row.provenance == null) continue
    const provenance = parseVersionProvenance(row.provenance)
    if (provenance === null) continue
    const map = provenanceByWorkflow.get(row.workflowId) ?? {}
    map[`${row.version}`] = provenance
    provenanceByWorkflow.set(row.workflowId, map)
  }

  // Schedule ownership (design decision 8 of harden-run-correctness): the
  // account's LIVE registrations name their owning device — at most one per
  // workflow (the ownership partial unique index), so a plain loop cannot
  // collide. Account scoping rides the workflow join; only non-deleted
  // workflows are keyed (the map must not dangle behind the `workflows`
  // array). A registration whose device row vanished cannot exist through
  // normal flows (device removal withdraws registrations in the same
  // transaction that flips the status), so no device-status filter here.
  const ownerRows = await db
    .select({
      workflowId: scheduleRegistrations.workflowId,
      clientId: workflows.clientId,
      deviceId: scheduleRegistrations.deviceId,
      deviceName: devices.name,
    })
    .from(scheduleRegistrations)
    .innerJoin(workflows, eq(workflows.id, scheduleRegistrations.workflowId))
    .innerJoin(devices, eq(devices.id, scheduleRegistrations.deviceId))
    .where(and(eq(workflows.accountId, opts.accountId), isNull(scheduleRegistrations.withdrawnAt)))

  const liveWorkflowIds = new Set(workflowRows.map((row) => row.id))
  const scheduleOwnerByWorkflow: Record<string, ScheduleOwnerRef> = {}
  for (const row of ownerRows) {
    if (!liveWorkflowIds.has(row.workflowId)) continue
    scheduleOwnerByWorkflow[row.clientId] = { deviceId: row.deviceId, deviceName: row.deviceName }
  }

  return {
    workflows: workflowRows.map((row) => {
      const envelopes = versionsByWorkflow.get(row.id) ?? new Map<number, VersionEnvelope>()
      const markerVersion = [...envelopes.entries()].find(([, envelope]) => envelope.active === true)?.[0] ?? null
      const highestVersion = envelopes.size > 0 ? Math.max(...envelopes.keys()) : null
      // Device-reported active version survives via the envelope marker; fall
      // back to the highest stored version when no marker exists.
      const activeVersion = markerVersion ?? highestVersion
      const activeEnvelope = activeVersion !== null ? envelopes.get(activeVersion) : undefined
      const provenance = provenanceByWorkflow.get(row.id)
      return {
        clientId: row.clientId,
        name: row.name,
        activeVersion,
        versions: Object.fromEntries(
          [...envelopes.entries()].map(([version, envelope]) => [`${version}`, envelope.doc]),
        ),
        approvals: approvalsByWorkflow.get(row.id) ?? {},
        testCases: activeEnvelope?.testCases ?? [],
        ratings: activeEnvelope?.ratings ?? [],
        ...(activeEnvelope?.autonomy !== undefined ? { autonomy: activeEnvelope.autonomy } : {}),
        // add-launch-metrics: the map only exists when at least one version
        // has non-null provenance — legacy workflows read exactly as before.
        ...(provenance !== undefined ? { provenance } : {}),
      }
    }),
    scheduleOwnerByWorkflow,
    workflowIdByClientId: Object.fromEntries(workflowRows.map((row) => [row.clientId, row.id])),
  }
}
