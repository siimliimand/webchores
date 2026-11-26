import { and, eq, isNull } from 'drizzle-orm'
import type { Db } from './db/client.js'
import { devices, expectedRuns, scheduleRegistrations } from './db/schema.js'
import { hashDeviceToken, isPlausibleDeviceToken } from './pairing.js'

/**
 * Device removal (task 9.12): the one place that flips a device to
 * `removed` and withdraws its server-side state. Extracted from the unpair
 * route (DELETE /api/v1/devices/:id, task 9.3) so the uninstall
 * capability route reuses EXACTLY the same semantics — never a second copy:
 *
 * - the device row flips to status 'removed' (+ removedAt) — the token hash
 *   lookup filters removed rows, so the token stops working everywhere;
 * - its schedule registrations stamp withdrawnAt (live rows only);
 * - its still-open expected runs (state 'expected', not yet withdrawn) stamp
 *   withdrawnAt — the missed-run detector must never email for a removed
 *   device. Received/terminal rows keep their history.
 *
 * Everything runs in ONE transaction: a removal half-applied would either
 * keep a dead token authenticating or lose run history — never acceptable.
 */

export interface RemoveDeviceFilter {
  id: string
  /** When set, the removal only matches a device of this account (session-auth unpair). */
  accountId?: string
}

/**
 * Marks the matching ACTIVE device removed + withdraws its registrations and
 * open expected runs. Returns false when no active device matches (unknown,
 * foreign, or already removed) — the caller shapes its own 404/idempotent
 * response; nothing is written in that case.
 */
export async function removeDeviceAndWithdraw(db: Db, filter: RemoveDeviceFilter, now: Date): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [device] = await tx
      .select({ id: devices.id })
      .from(devices)
      .where(
        and(
          eq(devices.id, filter.id),
          // An already-removed device matches nothing: the caller decides
          // between 404 (session unpair) and an idempotent 200 (uninstall).
          eq(devices.status, 'active'),
          ...(filter.accountId !== undefined ? [eq(devices.accountId, filter.accountId)] : []),
        ),
      )
      .limit(1)
    if (!device) return false

    // Token stops working everywhere: authenticateDeviceToken filters removed.
    await tx.update(devices).set({ status: 'removed', removedAt: now }).where(eq(devices.id, filter.id))

    await tx
      .update(scheduleRegistrations)
      .set({ withdrawnAt: now })
      .where(and(eq(scheduleRegistrations.deviceId, filter.id), isNull(scheduleRegistrations.withdrawnAt)))

    await tx
      .update(expectedRuns)
      .set({ withdrawnAt: now })
      .where(
        and(
          eq(expectedRuns.deviceId, filter.id),
          eq(expectedRuns.state, 'expected'),
          isNull(expectedRuns.withdrawnAt),
        ),
      )

    return true
  })
}

export interface DeviceByToken {
  id: string
  accountId: string
  status: string
}

/**
 * Device-token lookup by sha256 hash WITHOUT the status filter — the uninstall
 * capability route needs to distinguish "unknown token" (401) from "known but
 * already removed" (idempotent 200 when the confirmation page is re-opened).
 * Authentication paths (requireDevice, authenticateDeviceToken) keep their
 * active-only filter; nothing here grants access, it only identifies a row.
 */
export async function findDeviceByToken(db: Db, token: string): Promise<DeviceByToken | null> {
  if (!isPlausibleDeviceToken(token)) return null
  const [device] = await db
    .select({ id: devices.id, accountId: devices.accountId, status: devices.status })
    .from(devices)
    .where(eq(devices.tokenHash, hashDeviceToken(token)))
    .limit(1)
  return device ?? null
}
