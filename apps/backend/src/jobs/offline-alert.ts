import { and, eq, isNull, sql } from 'drizzle-orm'
import { fromDrizzle } from 'pg-boss'
import type { Db } from '../db/client.js'
import { devices, expectedRuns, scheduleRegistrations } from '../db/schema.js'
import { QUEUES } from '../boss.js'
import { EMAIL_SEND_OPTIONS, offlineDeviceDedupeKey, type EmailJobPayload } from './payloads.js'
import { getOfflineAlertAfterDays } from '../settings.js'
import type { Alerts } from './alerts.js'

/**
 * The offline-period email job (device-sync spec "One email per offline
 * period", design decision 4 of add-offline-aware-scheduling). A daily sweep
 * reports devices that have gone silent with work outstanding:
 *
 * - candidate: an ACTIVE device with at least one live registration and at
 *   least one expected run in state 'awaiting-device' (not withdrawn) — a run
 *   the detector held because the computer was off;
 * - unseen for longer than the account's offlineAlertAfter threshold
 *   (account_settings row, default 3 days);
 * - one email per PERIOD: the current period is identified by the device's
 *   current lastSeenAt instant (`offline:<lastSeenAtIso>` — deterministic, and
 *   contact starts a new period). The claim flips
 *   devices.offline_notified_period_id to the period id and enqueues the
 *   email job in ONE transaction (pg-boss through the drizzle adapter), so a
 *   period can never email twice even under concurrent sweeps. A later
 *   offline stretch has a different lastSeenAt — a new period id — and can
 *   email again.
 *
 * The email resolves device name + waiting runs at send time (email-worker),
 * so the job payload carries only ids; dedupeKey embeds the period id as the
 * second guard (`offline-device:<deviceId>:<periodId>`).
 */

export interface OfflineAlertDeps {
  db: Db
  boss: { send: (name: string, data: object | null, options?: object) => Promise<string | null> }
  alerts: Alerts
  log: (line: string) => void
}

export interface OfflineAlertOptions {
  now?: Date
  /** Threshold override in days (tests); per-account settings otherwise. */
  thresholdDays?: number
}

export interface OfflineAlertResult {
  /** Devices examined this pass. */
  scanned: number
  /** Devices this pass claimed and enqueued an offline email for. */
  notified: number
}

export async function runOfflineAlert(deps: OfflineAlertDeps, options: OfflineAlertOptions = {}): Promise<OfflineAlertResult> {
  const now = options.now ?? new Date()

  // Candidates: active devices with a live registration AND at least one
  // awaiting-device run. The DISTINCT keeps a device with several waiting
  // runs to one row.
  const candidates = await deps.db
    .selectDistinct({
      id: devices.id,
      accountId: devices.accountId,
      lastSeenAt: devices.lastSeenAt,
      offlineNotifiedPeriodId: devices.offlineNotifiedPeriodId,
    })
    .from(devices)
    .innerJoin(scheduleRegistrations, eq(scheduleRegistrations.deviceId, devices.id))
    .innerJoin(expectedRuns, eq(expectedRuns.deviceId, devices.id))
    .where(
      and(
        eq(devices.status, 'active'),
        isNull(scheduleRegistrations.withdrawnAt),
        eq(expectedRuns.state, 'awaiting-device'),
        isNull(expectedRuns.withdrawnAt),
      ),
    )
    .limit(500)

  let notified = 0
  for (const device of candidates) {
    const thresholdDays = options.thresholdDays ?? (await getOfflineAlertAfterDays(deps.db, device.accountId))
    const offlineMs = now.getTime() - device.lastSeenAt.getTime()
    if (offlineMs <= thresholdDays * 24 * 60 * 60 * 1000) continue

    // The CURRENT offline period is the device's current lastSeenAt instant:
    // deterministic, and the next contact starts a fresh one.
    const periodId = `offline:${device.lastSeenAt.toISOString()}`
    if (device.offlineNotifiedPeriodId === periodId) continue // this period already emailed

    const payload: EmailJobPayload = {
      kind: 'offline-device',
      accountId: device.accountId,
      deviceId: device.id,
      dedupeKey: offlineDeviceDedupeKey(device.id, periodId),
    }

    // Atomic claim + enqueue in ONE transaction: two concurrent sweeps (or a
    // retry after a crash) can never double-email a period — the second claim
    // matches nothing once the marker is set.
    await deps.db.transaction(async (tx) => {
      const claimed = await tx
        .update(devices)
        .set({ offlineNotifiedPeriodId: periodId })
        .where(
          and(
            eq(devices.id, device.id),
            // Re-check the marker inside the claim: IS DISTINCT FROM keeps
            // rows whose marker is null eligible exactly once.
            sql`${devices.offlineNotifiedPeriodId} is distinct from ${periodId}`,
          ),
        )
        .returning({ id: devices.id })
      if (claimed.length === 0) return // another pass already claimed this period

      await deps.boss.send(QUEUES.email, payload, {
        ...EMAIL_SEND_OPTIONS,
        singletonKey: payload.dedupeKey,
        db: fromDrizzle(tx, sql),
      })
      notified += 1
    })
  }

  if (notified > 0) {
    deps.log(`[jobs:offline-alert] sent ${notified} offline-period email(s)`)
  }
  return { scanned: candidates.length, notified }
}
