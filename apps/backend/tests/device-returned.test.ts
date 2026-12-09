import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { devices, expectedRuns, scheduleRegistrations, workflows } from '../src/db/schema.js'
import { runReconciliation, STUCK_LAG_MS, type ReconcilerDeps } from '../src/jobs/reconcile.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, type Account } from './helpers/sync-fixtures.js'
import { createExpectedRun, createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * The device-return stamp, end to end (task 2.4, fix defect 2 / device-sync
 * spec "Expected runs are reconciled against received results"): a REAL
 * device-authed contact (the ping route through requireDevice) stamps
 * `expected_runs.device_returned_at` once on the device's awaiting rows, and
 * reconciliation measures its one-hour stuck rule from that instant:
 * - back and heartbeating for 61 minutes without delivering → flagged;
 * - back for 30 minutes → not flagged;
 * - never back → not flagged (device_returned_at stays null);
 * - back briefly, then off again for a day → STILL flagged (it had its
 *   chance).
 * Real wall clock everywhere — `runReconciliation`'s `now` is injected, the
 * HTTP contacts are not, so scenarios read the stamped instant back and
 * advance from it.
 */
describe.skipIf(!hasTestDatabase)('device return stamping (integration)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }
  /** Job fixtures bound to the PAIRED device, so runs await its real contacts. */
  let jobs: JobAccount
  let deps: ReconcilerDeps

  const GRACE_MS = 15 * 60 * 1000
  const alerts: Array<{ kind: string; message: string }> = []
  const recentAlerts = (): Array<{ kind: string; message: string }> => alerts

  beforeAll(async () => {
    db = await createTestDatabase('device_returned')
    app = await createTestApp(db)
    account = await createVerifiedAccount(app, db, 'device-returned@example.com')
    device = await pairDevice(app, account)

    // A workflow + live registration owned by the paired device (the
    // pairing surface's device id), so expected runs created below are
    // stamped by THIS device's requireDevice contacts.
    const workflowId = randomUUID()
    const registrationId = randomUUID()
    await db.db.insert(workflows).values({
      id: workflowId,
      accountId: account.userId,
      clientId: `client-${randomUUID().slice(0, 8)}`,
      name: 'Test workflow',
    })
    await db.db.insert(scheduleRegistrations).values({
      id: registrationId,
      deviceId: device.deviceId,
      workflowId,
      trigger: { kind: 'daily', at: '08:00', timezone: 'UTC' },
      workflowVersion: 1,
      withdrawnAt: null,
    })
    jobs = { accountId: account.userId, deviceId: device.deviceId, workflowId, registrationId }

    deps = {
      db: db.db,
      alerts: {
        async alert(alert) {
          alerts.push(alert)
        },
      },
      log: () => {},
    }
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  // The sweep is global (not account-scoped), so each test cleans its
  // fixtures to keep the next test's flagged counts absolute.
  afterEach(async () => {
    alerts.length = 0
    await db.db.delete(expectedRuns)
  })

  /** A real device-authed contact (requireDevice) via the ping route. */
  async function pingDevice(): Promise<void> {
    const res = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices/ping',
      headers: withBearer(device.token),
    })
    expect(res.statusCode).toBe(200)
  }

  async function deviceReturnedAtOf(expectedRunId: string): Promise<Date | null> {
    const [row] = await db.db
      .select({ deviceReturnedAt: expectedRuns.deviceReturnedAt })
      .from(expectedRuns)
      .where(eq(expectedRuns.id, expectedRunId))
    return row!.deviceReturnedAt
  }

  it('a device-authed contact stamps awaiting rows at once, ONCE, and only its own', async () => {
    const awaiting = await createExpectedRun(db.db, jobs, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      state: 'awaiting-device',
      identitySuffix: 'awaiting',
    })
    // A run in a pre-await state and ANOTHER device's awaiting run must not
    // be touched by this device's contact.
    const notAwaiting = await createExpectedRun(db.db, jobs, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      identitySuffix: 'expected',
    })
    const otherDevice = await createJobAccount(db.db)
    const otherRun = await createExpectedRun(db.db, otherDevice, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      state: 'awaiting-device',
      identitySuffix: 'other-device',
    })

    await pingDevice()

    const first = await deviceReturnedAtOf(awaiting.id)
    expect(first).not.toBeNull()
    // The stamp is the contact's instant — essentially now.
    expect(first!.getTime()).toBeGreaterThan(Date.now() - 5000)
    expect(await deviceReturnedAtOf(notAwaiting.id)).toBeNull()
    expect(await deviceReturnedAtOf(otherRun.id)).toBeNull()

    // A later contact must NOT move the stamp (the IS NULL guard: set once
    // per awaiting row — the FIRST post-offline contact).
    await pingDevice()
    const second = await deviceReturnedAtOf(awaiting.id)
    expect(second!.getTime()).toBe(first!.getTime())
  })

  it('back and heartbeating for 61 minutes without delivering → flagged', async () => {
    const run = await createExpectedRun(db.db, jobs, {
      lateWindowEnd: new Date(Date.now() - 60 * 60 * 1000),
      state: 'awaiting-device',
      identitySuffix: 'heartbeating-61',
    })
    await pingDevice() // the device's return — stamps the row
    const returnedAt = (await deviceReturnedAtOf(run.id))!

    // Continued contact every 15 minutes: the stamp never moves, and at
    // reconciliation time the device is still in contact (fresh lastSeenAt)
    // — the row is flagged anyway, because no state arrived for over an
    // hour since the return.
    await pingDevice()
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(returnedAt.getTime() + 61 * 60 * 1000) })
      .where(eq(devices.id, device.deviceId))

    const result = await runReconciliation(deps, {
      now: new Date(returnedAt.getTime() + 61 * 60 * 1000),
      graceMs: GRACE_MS,
    })

    expect(result.flagged).toBe(1)
    expect(recentAlerts()).toHaveLength(1)
    expect(recentAlerts()[0]!.kind).toBe('stuck-expected-run')
    expect(recentAlerts()[0]!.message).toContain('awaiting-device')
  })

  it('back for 30 minutes without delivering → not flagged', async () => {
    const run = await createExpectedRun(db.db, jobs, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      state: 'awaiting-device',
      identitySuffix: 'back-30',
    })
    await pingDevice()
    const returnedAt = (await deviceReturnedAtOf(run.id))!
    expect(returnedAt.getTime()).toBeLessThan(Date.now() + STUCK_LAG_MS)

    const result = await runReconciliation(deps, {
      now: new Date(returnedAt.getTime() + 30 * 60 * 1000),
      graceMs: GRACE_MS,
    })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('never back (no contact since awaiting began) → not flagged', async () => {
    await createExpectedRun(db.db, jobs, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      state: 'awaiting-device',
      identitySuffix: 'never-back',
    })
    // No ping at all — and push lastSeenAt clearly before the due time so
    // the device reads as offline the whole time.
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(Date.now() - 6 * 60 * 60 * 1000) })
      .where(eq(devices.id, device.deviceId))

    const result = await runReconciliation(deps, {
      now: new Date(Date.now() + 24 * 60 * 60 * 1000),
      graceMs: GRACE_MS,
    })

    expect(result.flagged).toBe(0)
    expect(recentAlerts()).toHaveLength(0)
  })

  it('back briefly, then off again for a day → still flagged (it had its chance)', async () => {
    const run = await createExpectedRun(db.db, jobs, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
      state: 'awaiting-device',
      identitySuffix: 'brief-return',
    })
    await pingDevice() // the brief return — the one stamp it gets
    const returnedAt = (await deviceReturnedAtOf(run.id))!

    // Off again: lastSeenAt rolls back before the due time, but the stamp
    // stays (set once per awaiting row). A day later the row is still
    // awaiting → flagged, measured from that first return.
    await db.db
      .update(devices)
      .set({ lastSeenAt: new Date(Date.now() - 6 * 60 * 60 * 1000) })
      .where(eq(devices.id, device.deviceId))
    expect((await deviceReturnedAtOf(run.id))!.getTime()).toBe(returnedAt.getTime())

    const result = await runReconciliation(deps, {
      now: new Date(returnedAt.getTime() + 24 * 60 * 60 * 1000),
      graceMs: GRACE_MS,
    })

    expect(result.flagged).toBe(1)
    expect(recentAlerts()[0]!.kind).toBe('stuck-expected-run')
  })
})
