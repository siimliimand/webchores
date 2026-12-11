import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { asc, eq, sql } from 'drizzle-orm'
import type { IngestBody } from '../src/routes/schemas.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, insertBareDevice, pairDevice, runResultEntry, stepLog, type Account } from './helpers/sync-fixtures.js'
import { deviceContactDays, runWaits, runs, stepLogs } from '../src/db/schema.js'

/**
 * Soak instrumentation storage (add-soak-evidence-report tasks 1.3 + 1.4 +
 * the device-sync delta spec):
 *
 * - the wait history: ingest opens a run_waits row when a run reports a
 *   waiting status (with the wire's waitingOrigin) and closes it when the
 *   same run next reports another state — wait→success, wait→expired,
 *   re-delivered wait (exactly one), waiting→waiting hand-off, and
 *   out-of-order delivery (a stale waiting entry after the terminal one
 *   opens nothing);
 * - the download capture method (task 1.1): stored on the step log row;
 * - the contact count (task 1.4): heartbeats upsert one row per device per
 *   UTC day — and the table has NO per-contact timestamp column (the
 *   device-sync spec's "MUST NOT store the time of each contact", checked
 *   against the live schema).
 */

const INGEST = '/api/v1/ingest'
const HEARTBEAT = '/api/v1/sync/heartbeat'

describe.skipIf(!hasTestDatabase)('soak storage (run waits, capture method, contact days)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }

  beforeAll(async () => {
    db = await createTestDatabase('soak_storage')
    app = await createTestApp(db)
    account = await createVerifiedAccount(app, db, 'soak-storage@example.com')
    device = await pairDevice(app, account)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  async function ingest(entries: IngestBody['entries']): Promise<void> {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries },
    })
    expect(res.statusCode).toBe(200)
  }

  async function waitsOf(clientRunId: string): Promise<Array<typeof runWaits.$inferSelect>> {
    const [run] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, clientRunId))
    expect(run).toBeDefined()
    return db.db.select().from(runWaits).where(eq(runWaits.runId, run!.id)).orderBy(asc(runWaits.startedAt), asc(runWaits.kind))
  }

  it('wait then success: one closed sign-in wait with its site, start and end (device-sync spec "Wait then success")', async () => {
    await ingest([
      runResultEntry({
        id: 'outbox-wait-1',
        runId: 'run-wait-success',
        status: 'sign-in-requested',
        finishedAt: null,
        waitingOrigin: 'https://bank.example',
        log: [stepLog({ stepId: 's1', status: 'failed' })],
      }),
    ])
    let waits = await waitsOf('run-wait-success')
    expect(waits).toHaveLength(1)
    expect(waits[0]!.kind).toBe('sign-in-requested')
    expect(waits[0]!.siteOrigin).toBe('https://bank.example')
    expect(waits[0]!.endedAt).toBeNull() // open

    const start = waits[0]!.startedAt
    await ingest([runResultEntry({ id: 'outbox-wait-2', runId: 'run-wait-success', status: 'succeeded' })])
    waits = await waitsOf('run-wait-success')
    expect(waits).toHaveLength(1)
    expect(waits[0]!.endedAt).not.toBeNull() // closed by the terminal entry
    expect(waits[0]!.endedAt!.getTime()).toBeGreaterThanOrEqual(start.getTime())

    // The run row itself keeps last-write-wins: succeeded.
    const [run] = await db.db.select({ status: runs.status }).from(runs).where(eq(runs.clientRunId, 'run-wait-success'))
    expect(run?.status).toBe('succeeded')
  })

  it('wait then expired: the wait closes (the span logic lives in the report, not storage)', async () => {
    await ingest([
      runResultEntry({ id: 'outbox-exp-1', runId: 'run-wait-expired', status: 'sign-in-requested', finishedAt: null }),
      runResultEntry({ id: 'outbox-exp-2', runId: 'run-wait-expired', status: 'expired-missed' }),
    ])
    const waits = await waitsOf('run-wait-expired')
    expect(waits).toHaveLength(1)
    expect(waits[0]!.endedAt).not.toBeNull()
  })

  it('re-delivered waiting entry: exactly one open wait (device-sync spec "Re-delivered wait")', async () => {
    const entry = runResultEntry({ id: 'outbox-dup-1', runId: 'run-wait-dup', status: 'sign-in-requested', finishedAt: null })
    await ingest([entry, entry])
    const waits = await waitsOf('run-wait-dup')
    expect(waits).toHaveLength(1)
    expect(waits[0]!.endedAt).toBeNull()
  })

  it('waiting → waiting: the earlier wait closes when the other kind is reported', async () => {
    await ingest([
      runResultEntry({
        id: 'outbox-hand-1',
        runId: 'run-wait-handoff',
        status: 'sign-in-requested',
        finishedAt: null,
        log: [stepLog({ stepId: 's1', status: 'failed', startedAt: '2026-11-26T09:00:00.000Z', finishedAt: '2026-11-26T09:00:02.000Z' })],
      }),
    ])
    await ingest([
      runResultEntry({
        id: 'outbox-hand-2',
        runId: 'run-wait-handoff',
        status: 'ask-human',
        finishedAt: null,
        log: [
          stepLog({ stepId: 's1', status: 'succeeded', startedAt: '2026-11-26T09:00:00.000Z', finishedAt: '2026-11-26T09:05:00.000Z' }),
          stepLog({ stepId: 's2', status: 'failed', startedAt: '2026-11-26T09:05:00.000Z', finishedAt: '2026-11-26T09:05:01.000Z' }),
        ],
      }),
    ])
    await ingest([runResultEntry({ id: 'outbox-hand-3', runId: 'run-wait-handoff', status: 'succeeded' })])
    const waits = await waitsOf('run-wait-handoff')
    expect(waits.map((row) => row.kind)).toEqual(['sign-in-requested', 'ask-human'])
    for (const row of waits) expect(row.endedAt).not.toBeNull()
  })

  it('wait times come from the device record, not from arrival (results queued through a backend outage)', async () => {
    // The device paused at 09:00:02 on day 1 and the run finished on day 2;
    // both entries are delivered "now" (much later), as after the soak's
    // backend-offline-day drill. The wait must keep the device's instants.
    await ingest([
      runResultEntry({
        id: 'outbox-late-1',
        runId: 'run-wait-late',
        status: 'sign-in-requested',
        finishedAt: null,
        waitingOrigin: 'https://bank.example',
        log: [stepLog({ stepId: 's1', status: 'failed', startedAt: '2026-11-26T09:00:00.000Z', finishedAt: '2026-11-26T09:00:02.000Z' })],
      }),
      runResultEntry({ id: 'outbox-late-2', runId: 'run-wait-late', status: 'succeeded', finishedAt: '2026-11-27T10:00:00.000Z' }),
    ])
    const waits = await waitsOf('run-wait-late')
    expect(waits).toHaveLength(1)
    expect(waits[0]!.startedAt.toISOString()).toBe('2026-11-26T09:00:02.000Z')
    expect(waits[0]!.endedAt!.toISOString()).toBe('2026-11-27T10:00:00.000Z')
  })

  it('a sign-in wait on a second site of the same run closes the first and opens its own', async () => {
    await ingest([
      runResultEntry({ id: 'outbox-site-1', runId: 'run-wait-sites', status: 'sign-in-requested', finishedAt: null, waitingOrigin: 'https://a.example' }),
    ])
    await ingest([
      runResultEntry({ id: 'outbox-site-2', runId: 'run-wait-sites', status: 'sign-in-requested', finishedAt: null, waitingOrigin: 'https://b.example' }),
    ])
    // Re-delivery of the first site's stale entry changes nothing.
    await ingest([
      runResultEntry({ id: 'outbox-site-1', runId: 'run-wait-sites', status: 'sign-in-requested', finishedAt: null, waitingOrigin: 'https://a.example' }),
    ])
    await ingest([runResultEntry({ id: 'outbox-site-3', runId: 'run-wait-sites', status: 'succeeded' })])
    const waits = await waitsOf('run-wait-sites')
    expect(waits.map((row) => row.siteOrigin).sort()).toEqual(['https://a.example', 'https://b.example'])
    for (const row of waits) expect(row.endedAt).not.toBeNull()
  })

  it('out-of-order delivery: a stale waiting entry after the terminal one opens nothing', async () => {
    await ingest([runResultEntry({ id: 'outbox-ooo-1', runId: 'run-wait-ooo', status: 'succeeded' })])
    // The same run's waiting entry re-delivered late (its outbox entry was
    // queued before the terminal one but arrives after it).
    await ingest([runResultEntry({ id: 'outbox-ooo-2', runId: 'run-wait-ooo', status: 'sign-in-requested', finishedAt: null })])
    const waits = await waitsOf('run-wait-ooo')
    expect(waits).toHaveLength(0) // no wait on a finished run
    // And a second terminal re-delivery still closes nothing (no rows at all).
    await ingest([runResultEntry({ id: 'outbox-ooo-3', runId: 'run-wait-ooo', status: 'succeeded' })])
    expect(await waitsOf('run-wait-ooo')).toHaveLength(0)
  })

  it('the wire rejects waitingOrigin on a terminal status and captureMethod on a non-download step (contract drift is a 400)', async () => {
    const badOrigin = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: { entries: [runResultEntry({ id: 'outbox-bad-origin', runId: 'run-bad-origin', status: 'succeeded', waitingOrigin: 'https://bank.example' })] },
    })
    expect(badOrigin.statusCode).toBe(400)

    const badMethod = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(device.token),
      payload: {
        entries: [
          runResultEntry({
            id: 'outbox-bad-method',
            runId: 'run-bad-method',
            status: 'succeeded',
            log: [stepLog({ stepId: 's1', type: 'navigate', captureMethod: 'watch' })],
          }),
        ],
      },
    })
    expect(badMethod.statusCode).toBe(400)
  })

  it('stores a download step capture method on the step log row (device-sync spec "Watched download")', async () => {
    await ingest([
      runResultEntry({
        id: 'outbox-method-1',
        runId: 'run-method',
        status: 'succeeded',
        log: [
          stepLog({ stepId: 's1', type: 'navigate' }),
          stepLog({ stepId: 's2', type: 'download', captureMethod: 'watch' }),
        ],
      }),
    ])
    const logs = await db.db
      .select({ stepId: stepLogs.stepId, type: stepLogs.type, captureMethod: stepLogs.captureMethod })
      .from(stepLogs)
      .innerJoin(runs, eq(stepLogs.runId, runs.id))
      .where(eq(runs.clientRunId, 'run-method'))
      .orderBy(asc(stepLogs.seq))
    expect(logs).toHaveLength(2)
    expect(logs[0]!.captureMethod).toBeNull() // navigate carries none
    expect(logs[1]!.captureMethod).toBe('watch')
  })

  it('heartbeats upsert one count per device per UTC day — and the table stores no per-contact time (device-sync spec "Idle Chrome for a day")', async () => {
    const beat = async (): Promise<void> => {
      const res = await app.app.inject({ method: 'POST', url: HEARTBEAT, headers: withBearer(device.token), payload: { nextDue: [] } })
      expect(res.statusCode).toBe(200)
    }
    await beat()
    await beat()
    await beat()

    const rows = await db.db
      .select({ deviceId: deviceContactDays.deviceId, day: deviceContactDays.day, count: deviceContactDays.count })
      .from(deviceContactDays)
      .where(eq(deviceContactDays.deviceId, device.deviceId))
    expect(rows).toHaveLength(1) // three contacts, ONE row — an aggregate, not a log
    expect(rows[0]!.count).toBe(3)
    expect(rows[0]!.day).toMatch(/^\d{4}-\d{2}-\d{2}$/)
    expect(rows[0]!.day).toBe(new Date().toISOString().slice(0, 10))

    // A second device counts separately (its own row for the same day).
    const otherDeviceId = await insertBareDevice(db, account.userId)
    await db.db.insert(deviceContactDays).values({ deviceId: otherDeviceId, day: rows[0]!.day, count: 1 })
    const all = await db.db.select().from(deviceContactDays)
    expect(all.filter((row) => row.day === rows[0]!.day)).toHaveLength(2)

    // "MUST NOT store the time of each contact": the table's columns are
    // exactly device_id, day and count — no timestamp column exists.
    const columns = await db.db.execute<{ column_name: string; data_type: string }>(
      sql`select column_name, data_type from information_schema.columns where table_name = 'device_contact_days' order by column_name`,
    )
    const names = columns.rows.map((row) => `${row.column_name}:${row.data_type}`).sort()
    expect(names).toEqual(['count:integer', 'day:text', 'device_id:uuid'])
  })
})
