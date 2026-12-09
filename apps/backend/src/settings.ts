import { eq } from 'drizzle-orm'
import type { Db } from './db/client.js'
import { accountSettings } from './db/schema.js'

/**
 * Account settings (design decision 4 of add-offline-aware-scheduling): the
 * offline-alert threshold. One row per account, created lazily on first PUT;
 * reads fall back to the default when the row is absent, so no seed data and
 * no NOT NULL dance anywhere — the default lives in exactly one place.
 *
 * Bounds (open question resolved per design: 1–14 days proposed): 1 keeps the
 * alert from firing on ordinary weekend silences, 14 keeps it from feeling
 * like a monthly newsletter.
 */

export const DEFAULT_OFFLINE_ALERT_DAYS = 3
export const MIN_OFFLINE_ALERT_DAYS = 1
export const MAX_OFFLINE_ALERT_DAYS = 14

/** The account's threshold (user.id — the account edge every table uses). */
export async function getOfflineAlertAfterDays(db: Db, accountId: string): Promise<number> {
  const [row] = await db
    .select({ days: accountSettings.offlineAlertAfterDays })
    .from(accountSettings)
    .where(eq(accountSettings.accountId, accountId))
    .limit(1)
  return row?.days ?? DEFAULT_OFFLINE_ALERT_DAYS
}

/** Upserts the threshold and returns the stored value. */
export async function setOfflineAlertAfterDays(db: Db, accountId: string, days: number): Promise<number> {
  const [row] = await db
    .insert(accountSettings)
    .values({ accountId, offlineAlertAfterDays: days })
    .onConflictDoUpdate({ target: accountSettings.accountId, set: { offlineAlertAfterDays: days } })
    .returning({ days: accountSettings.offlineAlertAfterDays })
  return row!.days
}
