import { randomUUID } from 'node:crypto'
import type { Db } from '../../src/db/client.js'
import { devices, expectedRuns, scheduleRegistrations, user, workflows } from '../../src/db/schema.js'
import type { ExpectedRunState } from '../../src/db/schema/app.js'

/**
 * Row factories for the jobs tests (9.7–9.11). Direct inserts keep the
 * fixtures small and precise — the auth/pairing flows under test elsewhere
 * cover the real signup/pair paths.
 */

export interface JobAccount {
  accountId: string
  deviceId: string
  workflowId: string
  registrationId: string
}

export async function createJobAccount(
  db: Db,
  overrides: { accountId?: string; withdrawnAt?: Date; lastSeenAt?: Date } = {},
): Promise<JobAccount> {
  const accountId = overrides.accountId ?? randomUUID()
  const deviceId = randomUUID()
  const workflowId = randomUUID()
  const registrationId = randomUUID()

  await db.insert(user).values({
    id: accountId,
    name: 'Jobs Test',
    email: `${accountId}@jobs.test`,
  })
  await db.insert(devices).values({
    id: deviceId,
    accountId,
    name: 'Browser extension',
    tokenHash: randomUUID(), // uniqueness is all tests need here
    // The detector's online/offline classification reads this instant, so
    // offline-device tests pin it explicitly (default: server now — online).
    ...(overrides.lastSeenAt !== undefined ? { lastSeenAt: overrides.lastSeenAt } : {}),
  })
  await db.insert(workflows).values({
    id: workflowId,
    accountId,
    clientId: `client-${randomUUID().slice(0, 8)}`,
    name: 'Test workflow',
  })
  await db.insert(scheduleRegistrations).values({
    id: registrationId,
    deviceId,
    workflowId,
    trigger: { kind: 'daily', at: '08:00', timezone: 'UTC' },
    workflowVersion: 1,
    withdrawnAt: overrides.withdrawnAt ?? null,
  })

  return { accountId, deviceId, workflowId, registrationId }
}

export interface ExpectedRunFixture {
  id: string
  dueTime: Date
  lateWindowEnd: Date
}

export async function createExpectedRun(
  db: Db,
  account: JobAccount,
  opts: {
    /** Absolute late window end (checked against the detector's `now`). */
    lateWindowEnd: Date
    dueTime?: Date
    state?: ExpectedRunState
    withdrawnAt?: Date | null
    identitySuffix?: string
    /** Overrides the default `${workflowId}@${dueIso}` identity — ingest-matching tests pass occurrenceIdentity(clientId, dueIso). */
    identity?: string
    /** The device's first post-offline contact (reconciliation's stuck rule). Absent → null (device never returned). */
    deviceReturnedAt?: Date
  },
): Promise<ExpectedRunFixture> {
  const id = randomUUID()
  const dueTime = opts.dueTime ?? new Date(opts.lateWindowEnd.getTime() - 30 * 60 * 1000)
  await db.insert(expectedRuns).values({
    id,
    scheduleRegistrationId: account.registrationId,
    workflowId: account.workflowId,
    deviceId: account.deviceId,
    dueTime,
    identity:
      opts.identity ??
      `${account.workflowId}@${dueTime.toISOString()}${opts.identitySuffix ? `#${opts.identitySuffix}` : ''}`,
    lateWindowEnd: opts.lateWindowEnd,
    state: opts.state ?? 'expected',
    withdrawnAt: opts.withdrawnAt ?? null,
    ...(opts.deviceReturnedAt !== undefined ? { deviceReturnedAt: opts.deviceReturnedAt } : {}),
  })
  return { id, dueTime, lateWindowEnd: opts.lateWindowEnd }
}
