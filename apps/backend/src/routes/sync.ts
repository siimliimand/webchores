import type { FastifyInstance } from 'fastify'
import { sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { getAccountBackup, replaceAccountBackup } from '../sync/backup.js'
import { listPendingWithdrawals, replaceDeviceRegistrations } from '../sync/registrations.js'
import { extendExpectedRunHorizon } from '../sync/horizon.js'
import { checkSchedulerHealth } from '../sync/heartbeat.js'
import { acknowledgeFlags, listPendingFlags } from '../sync/flags.js'
import type { Alerts } from '../jobs/alerts.js'
import { LogAlerts } from '../jobs/alerts.js'
import { requireDevice, validateBody } from './helpers.js'
import { loadEntitlements, planRequiredReply } from '../billing/resolve.js'
import { writeAuditEntries } from '../sync/audit.js'
import { countPendingConnectorDrafts } from '../connector/device.js'
import { loadTrialStatus } from '../ai/trial.js'
import { deviceContactDays } from '../db/schema.js'
import {
  heartbeatBodySchema,
  syncBackupBodySchema,
  syncSchedulesBodySchema,
  type HeartbeatBody,
  type SyncBackupBody,
  type SyncSchedulesBody,
} from './schemas.js'

export interface SyncRoutesDeps {
  db: Db
  /**
   * Alert channel for heartbeat scheduler-health discrepancies (defaults to
   * the stderr LogAlerts); buildApp passes the SAME instance the workers use,
   * so one ALERTS_WEBHOOK_URL wiring covers everything.
   */
  alerts?: Alerts
  /**
   * Whether the hosted-AI route is ON (add-hosted-ai-drafting task 3.1:
   * `AI_VENDOR` set). Rides every heartbeat reply as the ADDITIVE
   * `hostedAiAvailable` flag — the device hides the hosted route picker
   * entry while it is false, so a switched-off route never shows.
   */
  hostedAiAvailable?: boolean
}

/**
 * Device sync routes (tasks 9.4 + 9.5 + the contact wave of
 * add-offline-aware-scheduling). All device-authed; full-state semantics live
 * in `src/sync/`:
 *
 * - POST /api/v1/sync/heartbeat — the regular contact (service-worker start
 *   + every 15 min while Chrome runs, design decision 1): refreshes
 *   lastSeenAt (requireDevice), upserts the device's UTC-day contact count
 *   (add-soak-evidence-report, design decision 5 — an aggregate per device
 *   and day, never per-contact times) and compares the payload's next-due
 *   list with the device's live registrations, alerting discrepancies at once.
 *   Response (pinned wire contract, harden-run-correctness design decision 8
 *   — was `204` empty before the schedule-ownership wave):
 *   `{ withdrawnWorkflows: [{ clientId, name, withdrawnAtIso }] }` — the
 *   workflows withdrawn from THIS device by schedule-ownership moves that it
 *   has not acknowledged yet (shape documented on `WithdrawnWorkflowRef`).
 *   The former owner disables its local schedules for these and shows a
 *   notice; the list re-delivers on every contact until its next schedules
 *   sync no longer carries the workflow.
 *   Additive since add-ratings-and-autonomy (task 5.2, design decision 7):
 *   the reply also carries `pendingFlags: [{ id, workflowClientId, runId,
 *   reason }]` — THIS device's unacknowledged web-app run flags, oldest
 *   first, `[]` when none (shape on `pendingFlagSchema`; `runId` is the
 *   DEVICE's client run id). The device applies each flag (demote one rung,
 *   open a rating prompt — never promote) and echoes the ids back in the
 *   request's `acknowledgedFlagIds`, which stamps `acknowledged_at` here
 *   (this device's rows only; unknown ids silently ignored). The ack runs
 *   BEFORE the pending list is read, so a flag acknowledged in this contact
 *   is not re-delivered in the same reply.
 *   Additive since add-billing (device-sync spec "The device learns its plan
 *   at each contact"): the reply also carries `plan` and `entitlements`
 *   (loadEntitlements — the SAME decision every enforcement point makes).
 *   ALWAYS present: with BILLING_ENFORCED off the plan is only REPORTED and
 *   the entitlements are the full set, so the device keeps today's behaviour
 *   and caches the values for use while offline. A plan answer never
 *   unpairs; heartbeats are never gated.
 *   Additive since add-chat-connector (task 2.4, contract 5): the reply also
 *   carries `pendingDrafts` — the account's UNACKNOWLEDGED connector-draft
 *   count (`> 0` sends the device into the pull-and-acknowledge step, design
 *   decision 5; the zod shape lives on `heartbeatReplySchema`).
 * - POST /api/v1/sync/schedules — full-state replace of THE DEVICE's
 *   registrations (`replaceDeviceRegistrations`), then the horizon extension
 *   materializes this device's new expected runs
 *   (`extendExpectedRunHorizon`, shared occurrence code, trigger timezone).
 *   The response carries the same `withdrawnWorkflows` list (non-empty when
 *   the payload still named a moved schedule: those entries were dropped as
 *   stale — see replaceDeviceRegistrations).
 * - POST /api/v1/sync/backup  — full-state replace of the ACCOUNT's workflow
 *   backup: workflows + all versions (jsonb envelope with testCases + active
 *   marker), calling device's approvals device-scoped.
 *   Add-billing: gated by the `backup` entitlement — a plan without it gets
 *   the feature answer `402 { error: 'plan-required', entitlement: 'backup',
 *   message }` (device-sync spec "Plan answers never unpair a device": the
 *   device stays paired, shows the upgrade path and keeps delivering run
 *   results). Enforcement off → never gated; pilot accounts always allowed
 *   (the pure entitlements() handles both).
 * - GET  /api/v1/sync/backup  — the restore payload, shape-mirrored with the
 *   POST body; approvals returned as METADATA only (the restoring device
 *   decides approval — restored versions arrive unapproved). The response
 *   also carries `scheduleOwnerByWorkflow` (read-only sibling map, design
 *   decision 8 of harden-run-correctness): per workflow with a LIVE schedule
 *   registration, the owning device's `{ deviceId, deviceName }` keyed by
 *   clientId — the approval screen's "This workflow is scheduled on
 *   <device>; approving moves it here". Unscheduled workflows are absent
 *   from the map. POST-back stays `{ workflows: response.workflows }`.
 *   Same `backup` entitlement gate as the POST (same 402 shape).
 */
export function registerSyncRoutes(app: FastifyInstance, deps: SyncRoutesDeps): void {
  app.post(
    '/api/v1/sync/heartbeat',
    { preValidation: [requireDevice({ db: deps.db }), validateBody(heartbeatBodySchema)] },
    async (request, reply) => {
      const body = request.body as HeartbeatBody
      const device = request.device!
      // Contact count (add-soak-evidence-report, design decision 5 + task
      // 1.4): one AGGREGATE row per device per UTC day, `count + 1` per
      // heartbeat. The table has no per-contact timestamp — it cannot become
      // a contact log; it answers only "how often did this device check in"
      // (the 15- vs 30-minute cadence measurement decision 007's revisit
      // trigger waits for). First thing in the handler, so the count lands
      // even if a later step fails.
      const day = new Date().toISOString().slice(0, 10)
      await deps.db
        .insert(deviceContactDays)
        .values({ deviceId: device.id, day, count: 1 })
        .onConflictDoUpdate({
          target: [deviceContactDays.deviceId, deviceContactDays.day],
          set: { count: sql`${deviceContactDays.count} + 1` },
        })
      await checkSchedulerHealth(deps.db, deps.alerts ?? new LogAlerts(), {
        deviceId: device.id,
        nextDue: body.nextDue,
        // The schedules the device ITSELF reported holding no alarm for
        // (fix-offline-and-recorder-review design decision 1) — alerted as
        // `missing-schedule-alarm` and excluded from the absent-from-list check.
        missing: body.missing,
      })
      const withdrawnWorkflows = await listPendingWithdrawals(deps.db, { deviceId: device.id })
      // Run-flag round trip (add-ratings-and-autonomy, design decision 7):
      // acknowledge first, then read what is still pending, so this reply
      // never re-delivers a flag the device just acked.
      const acknowledged = await acknowledgeFlags(deps.db, {
        deviceId: device.id,
        flagIds: body.acknowledgedFlagIds,
      })
      if (acknowledged > 0) {
        request.log.info(`[sync] heartbeat device=${device.id} flags acknowledged=${acknowledged}`)
      }
      const pendingFlags = await listPendingFlags(deps.db, { deviceId: device.id })
      // The plan rides every contact (add-billing, device-sync spec "The
      // device learns its plan at each contact"): the SAME loadEntitlements
      // every enforcement point uses. Never gated, never un-pairing; the
      // device caches both fields for use while offline.
      const billing = await loadEntitlements(deps.db, device.accountId)
      // The pending-draft announcement (add-chat-connector task 2.4,
      // contract 5, device-sync spec "The heartbeat reply MUST announce
      // pending connector drafts"): ONE COUNT over the account's
      // connector_drafts rows (countPendingConnectorDrafts — the ack
      // endpoint DELETES acknowledged rows, so every remaining row counts).
      // Like the plan/entitlements load above this is a plain awaited query
      // with NO try/catch: a failure fails the contact like any other 500.
      // A silent 0 on error is exactly the bug that path would plant — the
      // device would skip its pull step and the drafts would sit unnoticed
      // until the next contact.
      const pendingDrafts = await countPendingConnectorDrafts(deps.db, device.accountId)
      return reply.code(200).send({
        withdrawnWorkflows,
        pendingFlags,
        plan: billing.plan,
        entitlements: billing.entitlements,
        // add-hosted-ai-drafting (task 3.1, additive): whether the hosted
        // drafting route is switched on server-side (AI_VENDOR set). The
        // device caches it with the plan and hides the picker entry when
        // false; a lagging backend's omission reads as "unknown → visible"
        // (the picker spec offers the route to every user — the relay's
        // 503 hosted-ai-off stays the honest backstop).
        hostedAiAvailable: deps.hostedAiAvailable === true,
        // add-chat-connector (task 2.4, additive): the pending-draft count.
        // A lagging backend's omission reads as undefined → no pull; the
        // count re-announces on every contact anyway.
        pendingDrafts,
        // add-guided-builder (task 4.4, additive): the trial snapshot for
        // the builder's route picker. One awaited query pair like the plan
        // load above — a failure fails the contact like any other 500.
        trial: await loadTrialStatus(deps.db, device.accountId),
      })
    },
  )

  app.post(
    '/api/v1/sync/schedules',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncSchedulesBodySchema)],
    },
    async (request, reply) => {
      const body = request.body as SyncSchedulesBody
      const device = request.device!
      const result = await replaceDeviceRegistrations(deps.db, {
        deviceId: device.id,
        accountId: device.accountId,
        schedules: body.schedules,
        withdrawnClientIds: body.withdrawn,
      })
      // After the full-state replace: append this device's horizon. Idempotent
      // (also run by the reconciliation sweep), so no extra transactional
      // coupling is needed.
      const horizon = await extendExpectedRunHorizon({ db: deps.db, deviceId: device.id })
      request.log.info(
        `[sync] schedules device=${device.id} expected+${horizon.inserted} skipped=${horizon.skippedInvalidTrigger}`,
      )
      return reply.code(200).send({ ok: true, withdrawnWorkflows: result.withdrawnWorkflows })
    },
  )

  app.post(
    '/api/v1/sync/backup',
    {
      preValidation: [requireDevice({ db: deps.db }), validateBody(syncBackupBodySchema)],
      bodyLimit: 10 * 1024 * 1024,
    },
    async (request, reply) => {
      const body = request.body as SyncBackupBody
      const device = request.device!
      // Plan gate (add-billing): backup needs the `backup` entitlement while
      // enforcement is on. Pilots and enforcement-off keep today's behaviour
      // (entitlements() handles both); a refusal is the 402 feature answer —
      // the device stays paired and keeps delivering run results.
      const billing = await loadEntitlements(deps.db, device.accountId)
      if (billing.enforced && !billing.entitlements.backup) {
        request.log.info(`[sync] backup plan-required account=${device.accountId}`)
        return planRequiredReply(reply, 'backup')
      }
      const result = await replaceAccountBackup(deps.db, {
        accountId: device.accountId,
        deviceId: device.id,
        workflows: body.workflows,
      })
      request.log.info(
        `[sync] backup account=${device.accountId} stored=${result.stored} deleted=${result.deleted}`,
      )
      return reply.code(200).send({ ok: true })
    },
  )

  app.get('/api/v1/sync/backup', { preValidation: [requireDevice({ db: deps.db })] }, async (request, reply) => {
    const device = request.device!
    // Same `backup` gate as the POST — restore is the other half of the feature.
    const billing = await loadEntitlements(deps.db, device.accountId)
    if (billing.enforced && !billing.entitlements.backup) {
      request.log.info(`[sync] restore plan-required account=${device.accountId}`)
      return planRequiredReply(reply, 'backup')
    }
    const backup = await getAccountBackup(deps.db, { accountId: device.accountId })
    // Audit (harden-for-public-launch task 1.2): a restore is the device
    // FETCHING the account backup for import — the only honest read-side
    // event the server can see, and exactly what the spec's "restored on a
    // newly paired device" scenario asks the history to show. One
    // `version-restored` entry per returned workflow, actor = the fetching
    // device, in one small transaction of its own (the reads above are
    // already committed snapshots).
    if (backup.workflows.length > 0) {
      await deps.db.transaction(async (tx) => {
        await writeAuditEntries(
          tx,
          backup.workflows.flatMap((item) => {
            const workflowId = backup.workflowIdByClientId[item.clientId]
            if (workflowId === undefined) return [] // defensive: never audit an unlisted workflow
            return [
              {
                accountId: device.accountId,
                workflowId,
                event: 'version-restored' as const,
                ...(item.activeVersion !== null ? { version: item.activeVersion } : {}),
                actorKind: 'device' as const,
                actorId: device.id,
              },
            ]
          }),
          new Date(),
        )
      })
      request.log.info(`[sync] restore account=${device.accountId} device=${device.id} audited=${backup.workflows.length}`)
    }
    return reply.code(200).send(backup)
  })
}
