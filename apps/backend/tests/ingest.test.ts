import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, asc, eq } from 'drizzle-orm'
import { QUEUES, startJobs, type JobsHandle } from '../src/boss.js'
import { occurrenceIdentity } from '@bwa/workflow-schema'
import { applyIngestEntries } from '../src/ingest/apply.js'
import type { IngestBody } from '../src/routes/schemas.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import {
  createVerifiedAccount,
  insertBareDevice,
  insertBareUser,
  pairDevice,
  runResultEntry,
  signInEmailEntry,
  stepLog,
  type Account,
} from './helpers/sync-fixtures.js'
import { devices, expectedRuns, runs, scheduleRegistrations, stepLogs, workflows } from '../src/db/schema.js'

/**
 * Run-result ingest (task 9.6): runs + logs stored, expected runs matched via
 * the shared occurrence identity, last-write-wins for waiting → terminal
 * re-delivery, received-after-notice for late results, email job seam
 * (kinds + dedupeKeys), on-demand entries without a match, re-delivery
 * idempotency (double ingest, zero duplicate side effects), and account
 * scoping (device B cannot write into A's account).
 */

const INGEST = '/api/v1/ingest'

const DUE = '2026-12-01T08:00:00.000Z'
const identityFor = (clientId = 'wf-1') => occurrenceIdentity(clientId, DUE)

/** Seeds a live registration + one expected run for `clientId` due at DUE. */
async function seedExpectedRun(
  db: TestDatabase,
  opts: { email: string; clientId?: string; state?: 'expected' | 'missed-notice-sent' | 'awaiting-device' },
): Promise<{ accountId: string; deviceId: string; identity: string; workflowId: string }> {
  const accountId = await insertBareUser(db, opts.email)
  const deviceId = await insertBareDevice(db, accountId)
  const clientId = opts.clientId ?? 'wf-1'
  const [workflow] = await db.db
    .insert(workflows)
    .values({ accountId, clientId, name: 'Monthly statements' })
    .returning({ id: workflows.id })
  const [registration] = await db.db
    .insert(scheduleRegistrations)
    .values({
      deviceId,
      workflowId: workflow!.id,
      trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' },
      workflowVersion: 1,
    })
    .returning({ id: scheduleRegistrations.id })
  await db.db.insert(expectedRuns).values({
    scheduleRegistrationId: registration!.id,
    workflowId: workflow!.id,
    deviceId,
    dueTime: new Date(DUE),
    identity: identityFor(clientId),
    lateWindowEnd: new Date('2026-12-03T08:00:00.000Z'),
    ...(opts.state ? { state: opts.state } : {}),
  })
  return { accountId, deviceId, identity: identityFor(clientId), workflowId: workflow!.id }
}

describe.skipIf(!hasTestDatabase)('ingest route (device auth, jobs off)', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }

  beforeAll(async () => {
    db = await createTestDatabase('ingest_route')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'alice@example.com')
    deviceA = await pairDevice(app, accountA)
    const accountB = await createVerifiedAccount(app, db, 'bob@example.com')
    deviceB = await pairDevice(app, accountB)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('stores a scheduled run with its logs (run row carries the shared identity)', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-A',
            scheduledDueTime: DUE,
            noticeWanted: true,
            log: [
              stepLog({ stepId: 's1' }),
              stepLog({
                stepId: 's2',
                type: 'click',
                status: 'failed',
                checks: [{ name: 'element-present', passed: false }],
                error: 'not visible',
              }),
            ],
          }),
        ],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ accepted: 1 })

    const runRows = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-A'))
    expect(runRows).toHaveLength(1)
    const run = runRows[0]!
    expect(run.status).toBe('succeeded')
    expect(run.scheduledDueTime?.toISOString()).toBe(DUE)
    expect(run.occurrenceIdentity).toBe(identityFor('wf-1'))
    expect(run.triggerKind).toBe('schedule')
    expect(run.noticeWanted).toBe(true)
    expect(run.deviceId).toBe(deviceA.deviceId)

    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, run.id)).orderBy(asc(stepLogs.seq))
    expect(logs).toHaveLength(2)
    expect(logs[0]!.stepId).toBe('s1')
    expect(logs[1]!.stepId).toBe('s2')
    expect(logs[1]!.checks).toEqual([{ name: 'element-present', passed: false }])
    expect(logs[1]!.error).toBe('not visible')
  })

  it('stores step-log type and warnings verbatim; warnings is optional (task 10.5)', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-warn',
            scheduledDueTime: DUE,
            log: [
              stepLog({
                stepId: 's1',
                type: 'click',
                status: 'warned',
                warnings: ['fallback locator "css=a.next" matched at position 2 of 2'],
              }),
              stepLog({
                stepId: 's2',
                type: 'assert',
                checks: [{ name: 'text-visible', passed: true, expected: 'Done' }],
              }),
            ],
          }),
        ],
      },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ accepted: 1 })

    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-warn'))
    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, run!.id)).orderBy(asc(stepLogs.seq))
    expect(logs).toHaveLength(2)
    // type + warnings ride through to the row verbatim (never page content —
    // the interpreter pins warnings to doc-derived metadata).
    expect(logs[0]!.type).toBe('click')
    expect(logs[0]!.warnings).toEqual(['fallback locator "css=a.next" matched at position 2 of 2'])
    // Absent warnings → null, not a validation error: the field is optional.
    expect(logs[1]!.type).toBe('assert')
    expect(logs[1]!.warnings).toBeNull()
  })

  it('rejects the legacy interpreter log shape (checkResults/endedAt) — strictObject pins the wire field set', async () => {
    // The drift that broke every ingest (2026-12-09): the device sent the
    // interpreter's run-state keys (checkResults, endedAt, no type) verbatim.
    // Each must 400 as validation-error rather than silently drop fields.
    const legacyLog = {
      stepId: 's1',
      status: 'passed',
      checkResults: [{ check: 'textVisible', passed: true, expected: 'Statements' }],
      startedAt: '2026-11-26T09:00:00.000Z',
      endedAt: '2026-11-26T09:00:02.000Z',
    }
    const legacy = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: { entries: [{ ...runResultEntry({ runId: 'run-legacy' }), log: [legacyLog] }] },
    })
    expect(legacy.statusCode).toBe(400)
    expect(legacy.json().error).toBe('validation-error')

    // warnings must be an array of strings — not a free-form extra field.
    const badWarnings = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-bad-warn',
            log: [{ ...stepLog(), warnings: 'fallback locator matched' } as unknown as ReturnType<typeof stepLog>],
          }),
        ],
      },
    })
    expect(badWarnings.statusCode).toBe(400)
    expect(badWarnings.json().error).toBe('validation-error')
  })

  it('matches the ingesting device’s own expected run (identity via shared code)', async () => {
    // Seed an expected run for ACCOUNT A's device (the paired deviceA).
    const [workflow] = await db.db
      .insert(workflows)
      .values({ accountId: accountA.userId, clientId: 'wf-own', name: 'Own workflow' })
      .returning({ id: workflows.id })
    const [registration] = await db.db
      .insert(scheduleRegistrations)
      .values({
        deviceId: deviceA.deviceId,
        workflowId: workflow!.id,
        trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' },
        workflowVersion: 1,
      })
      .returning({ id: scheduleRegistrations.id })
    const ownIdentity = occurrenceIdentity('wf-own', DUE)
    const [expected] = await db.db
      .insert(expectedRuns)
      .values({
        scheduleRegistrationId: registration!.id,
        workflowId: workflow!.id,
        deviceId: deviceA.deviceId,
        dueTime: new Date(DUE),
        identity: ownIdentity,
        lateWindowEnd: new Date('2026-12-03T08:00:00.000Z'),
      })
      .returning({ id: expectedRuns.id })

    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-own',
            workflowClientId: 'wf-own',
            workflowName: 'Own workflow',
            scheduledDueTime: DUE,
          }),
        ],
      },
    })
    expect(res.statusCode).toBe(200)

    const [row] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.id, expected!.id))
    expect(row!.state).toBe('received')
    expect(row!.runId).not.toBeNull()
    const [run] = await db.db.select().from(runs).where(and(eq(runs.deviceId, deviceA.deviceId), eq(runs.clientRunId, 'run-own')))
    expect(row!.runId).toBe(run!.id)
  })

  it('last-write-wins: a waiting entry then a terminal entry for the same run updates the row', async () => {
    const waiting = runResultEntry({
      id: 'outbox-w1',
      runId: 'run-wait',
      workflowClientId: 'wf-wait',
      workflowName: 'Waiting workflow',
      status: 'sign-in-requested',
      scheduledDueTime: null,
      triggerKind: 'on-demand',
      finishedAt: null,
      noticeWanted: false,
      log: [stepLog({ stepId: 's1', status: 'failed', error: 'sign-in required' })],
    })
    const terminal = runResultEntry({
      id: 'outbox-w2',
      runId: 'run-wait',
      workflowClientId: 'wf-wait',
      workflowName: 'Waiting workflow',
      status: 'succeeded',
      scheduledDueTime: null,
      triggerKind: 'on-demand',
      noticeWanted: true,
      log: [stepLog({ stepId: 's1' }), stepLog({ stepId: 's2', type: 'extract' })],
    })
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: { entries: [waiting] },
    })
    expect(res.statusCode).toBe(200)
    const res2 = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: { entries: [terminal] },
    })
    expect(res2.statusCode).toBe(200)

    const runRows = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-wait'))
    expect(runRows).toHaveLength(1)
    const run = runRows[0]!
    expect(run.status).toBe('succeeded')
    expect(run.finishedAt?.toISOString()).toBe('2026-11-26T09:01:30.000Z')
    expect(run.occurrenceIdentity).toBeNull() // on-demand → no identity
    // Logs REPLACED, not appended: exactly the terminal entry's two steps.
    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, run.id))
    expect(logs).toHaveLength(2)
    expect(logs.every((log) => log.stepId !== 'x-none')).toBe(true)
  })

  it('a page-changed repair wait (ask-human + outcome on the log entry) validates and ingests like any waiting run (add-repair-flow tasks 1.1–1.3)', async () => {
    // The device pauses a run `ask-human` with reason `page-changed` and
    // delivers the waiting result: finishedAt null, and the failed step's
    // log entry carrying the free-string `outcome: 'page-changed'` (the
    // waiting reason is a NEW value on the EXISTING field) plus the matched
    // element's semantic identity (`matchedRole`/`matchedName`, task 1.1 —
    // semantic identity only, never page content). Both fields are additive
    // and nullable/optional: the entry must VALIDATE (no 400) and the run
    // row must land as a waiting run (last-write-wins: the later terminal
    // entry wins, exactly like the sign-in waiting entry above).
    const waiting = runResultEntry({
      id: 'outbox-repair-1',
      runId: 'run-repair',
      workflowClientId: 'wf-repair',
      workflowName: 'Repair workflow',
      status: 'ask-human',
      scheduledDueTime: null,
      triggerKind: 'on-demand',
      noticeWanted: false,
      finishedAt: null,
      log: [
        stepLog({
          stepId: 's2',
          type: 'click',
          status: 'failed',
          locatorMatched: null,
          matchedRole: 'button',
          matchedName: 'Export',
          outcome: 'page-changed',
        }),
      ],
    })
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: { entries: [waiting] },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ accepted: 1 })

    const runRows = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-repair'))
    expect(runRows).toHaveLength(1)
    const run = runRows[0]!
    expect(run.status).toBe('ask-human')
    expect(run.finishedAt).toBeNull() // still waiting for the repair flow
    expect(run.occurrenceIdentity).toBeNull() // on-demand → no identity

    // The step log row keeps the frozen column set (no page content): the
    // new identity/outcome fields validate at the boundary and are simply
    // not persisted columns (the same as `outcome: 'nothing-found'` today).
    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, run.id))
    expect(logs).toHaveLength(1)
    expect(logs[0]!.stepId).toBe('s2')
    expect(logs[0]!.status).toBe('failed')
    expect(logs[0]!.locatorMatched).toBeNull()

    // StrictObject still holds: an UNKNOWN field on the log entry is a 400.
    const leak = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          {
            ...runResultEntry({
              id: 'outbox-repair-2',
              runId: 'run-repair-leak',
              status: 'ask-human',
              finishedAt: null,
              scheduledDueTime: null,
              triggerKind: 'on-demand',
            }),
            log: [
              {
                ...stepLog({ stepId: 's2', matchedRole: 'button', matchedName: 'Export' }),
                snapshotText: 'SECRET page content',
              } as unknown as ReturnType<typeof stepLog>,
            ],
          },
        ],
      },
    })
    expect(leak.statusCode).toBe(400)
    expect(leak.json().error).toBe('validation-error')
  })

  it('a device-returns expired-missed settles an awaiting-device run to received (no notice)', async () => {
    const seeded = await seedExpectedRun(db, {
      email: 'route-await@example.com',
      clientId: 'wf-await',
      state: 'awaiting-device',
    })
    const applied = await applyIngestEntries(
      { db: db.db, boss: null },
      { id: seeded.deviceId, accountId: seeded.accountId, name: 'Browser extension' },
      {
        entries: [
          runResultEntry({
            runId: 'run-await',
            workflowClientId: 'wf-await',
            workflowName: 'Await workflow',
            status: 'expired-missed',
            scheduledDueTime: DUE,
            noticeWanted: true,
          }),
        ],
      },
    )
    expect(applied.accepted).toBe(1)

    // Spec scenario "Device returns": settled silently — state received,
    // noticeWanted was true yet the gate must NOT have prepared an email.
    const [expectedRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.identity, seeded.identity))
    expect(expectedRow!.state).toBe('received')
    expect(expectedRow!.runId).not.toBeNull()
    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-await'))
    expect(run!.noticeSentAt).toBeNull()
  })

  it('late result after a missed-run notice → received-after-notice, real outcome stored', async () => {
    const seeded = await seedExpectedRun(db, {
      email: 'route-late@example.com',
      clientId: 'wf-late',
      state: 'missed-notice-sent',
    })
    // Drive the seeded device directly (it has no bearer token; route-level
    // matching is proven by the test above).
    const applied = await applyIngestEntries(
      { db: db.db, boss: null },
      { id: seeded.deviceId, accountId: seeded.accountId, name: 'Browser extension' },
      {
        entries: [
          runResultEntry({
            runId: 'run-late',
            workflowClientId: 'wf-late',
            workflowName: 'Late workflow',
            status: 'failed-and-notified',
            scheduledDueTime: DUE,
            noticeWanted: true,
          }),
        ],
      },
    )
    expect(applied.accepted).toBe(1)

    const rows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.workflowId, seeded.workflowId))
    expect(rows).toHaveLength(1)
    expect(rows[0]!.state).toBe('received-after-notice')
    expect(rows[0]!.runId).not.toBeNull()
    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-late'))
    expect(run!.status).toBe('failed-and-notified')
    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, run!.id))
    expect(logs).toHaveLength(1)
  })

  it('on-demand entries (null due time) store without any expected-run match', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            id: 'outbox-od',
            runId: 'run-od',
            workflowClientId: 'wf-od',
            scheduledDueTime: null,
            triggerKind: 'on-demand',
          }),
        ],
      },
    })
    expect(res.statusCode).toBe(200)
    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-od'))
    expect(run).toBeDefined()
    expect(run!.scheduledDueTime).toBeNull()
    expect(run!.occurrenceIdentity).toBeNull()
    // Nothing flipped: no expected run links this run.
    const linked = await db.db.select().from(expectedRuns).where(eq(expectedRuns.runId, run!.id))
    expect(linked).toHaveLength(0)
  })

  it('stores supersededBy and settles the expected run for a skipped-superseded arrival', async () => {
    // Seed against deviceA ITSELF: expected-run matching is device-scoped,
    // so the route-ingesting device must own the expected run.
    const [workflow] = await db.db
      .insert(workflows)
      .values({
        accountId: accountA.userId,
        clientId: 'wf-superseded',
        name: 'Superseded workflow',
      })
      .returning({ id: workflows.id })
    const [registration] = await db.db
      .insert(scheduleRegistrations)
      .values({
        deviceId: deviceA.deviceId,
        workflowId: workflow!.id,
        trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' },
        workflowVersion: 1,
      })
      .returning({ id: scheduleRegistrations.id })
    const supersededIdentity = identityFor('wf-superseded')
    await db.db.insert(expectedRuns).values({
      scheduleRegistrationId: registration!.id,
      workflowId: workflow!.id,
      deviceId: deviceA.deviceId,
      dueTime: new Date(DUE),
      identity: supersededIdentity,
      lateWindowEnd: new Date('2026-12-03T08:00:00.000Z'),
    })

    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          runResultEntry({
            runId: 'run-superseded',
            workflowClientId: 'wf-superseded',
            workflowName: 'Superseded workflow',
            status: 'skipped-superseded',
            scheduledDueTime: DUE,
            // The wire contract: the occurrence that superseded this one.
            supersededBy: {
              id: 'wf-superseded|2026-12-08T08:00Z',
              dueTimeIso: '2026-12-08T08:00:00.000Z',
            },
          }),
        ],
      },
    })
    expect(res.statusCode).toBe(200)

    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-superseded'))
    expect(run!.status).toBe('skipped-superseded')
    expect(run!.supersededBy).toEqual({
      id: 'wf-superseded|2026-12-08T08:00Z',
      dueTimeIso: '2026-12-08T08:00:00.000Z',
    })
    // Expected-run matching treats it as any terminal arrival.
    const [expectedRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.identity, supersededIdentity))
    expect(expectedRow!.state).toBe('received')
    expect(expectedRow!.runId).toBe(run!.id)
  })

  it('rejects supersededBy without skipped-superseded, and malformed refs (strict schema)', async () => {
    const wrongStatus = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          {
            ...runResultEntry({ runId: 'run-sb-1' }),
            supersededBy: { id: 'occ-1', dueTimeIso: '2026-12-08T08:00:00.000Z' },
          },
        ],
      },
    })
    expect(wrongStatus.statusCode).toBe(400)
    expect(wrongStatus.json().error).toBe('validation-error')

    const malformed = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          {
            ...runResultEntry({ runId: 'run-sb-2', status: 'skipped-superseded' }),
            supersededBy: { id: 'occ-2' },
          },
        ],
      },
    })
    expect(malformed.statusCode).toBe(400)

    const emptyId = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: {
        entries: [
          {
            ...runResultEntry({ runId: 'run-sb-3', status: 'skipped-superseded' }),
            supersededBy: { id: '', dueTimeIso: '2026-12-08T08:00:00.000Z' },
          },
        ],
      },
    })
    expect(emptyId.statusCode).toBe(400)
  })

  it('page-content-shaped extras fail validation (strictObject pins the field set)', async () => {
    // A page-content-shaped extra field on a step log must be rejected —
    // the leak attempt rides in as an extra key on an otherwise valid entry.
    const leakAttempt = {
      ...runResultEntry({ log: [stepLog()] }),
      log: [
        {
          ...stepLog(),
          html: '<html><body>secret page text</body></html>',
        } as unknown as ReturnType<typeof stepLog>,
      ],
    }
    const leak = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: { entries: [leakAttempt] },
    })
    expect(leak.statusCode).toBe(400)
    expect(leak.json().error).toBe('validation-error')

    const extraTopLevel = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceA.token),
      payload: { entries: [{ ...runResultEntry(), screenshot: 'data:image/png;base64,…' }] },
    })
    expect(extraTopLevel.statusCode).toBe(400)

    const unauthed = await app.app.inject({
      method: 'POST',
      url: INGEST,
      payload: { entries: [] },
    })
    expect(unauthed.statusCode).toBe(401)
  })

  it('re-delivery is idempotent at the DB level: double ingest, one run, one log set, one state flip', async () => {
    const seeded = await seedExpectedRun(db, {
      email: 'route-retry@example.com',
      clientId: 'wf-retry',
    })
    const deps = { db: db.db, boss: null }
    const batch: IngestBody = {
      entries: [
        runResultEntry({
          id: 'outbox-r',
          runId: 'run-retry',
          workflowClientId: 'wf-retry',
          workflowName: 'Retry workflow',
          scheduledDueTime: DUE,
          noticeWanted: true,
        }),
        signInEmailEntry({ id: 'outbox-si', sites: ['https://bank.example'], reason: 'run' }),
      ],
    }
    const device = { id: seeded.deviceId, accountId: seeded.accountId, name: 'Browser extension' }

    await applyIngestEntries(deps, device, batch)
    await applyIngestEntries(deps, device, batch) // full re-delivery

    const runRows = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-retry'))
    expect(runRows).toHaveLength(1)
    const logs = await db.db.select().from(stepLogs).where(eq(stepLogs.runId, runRows[0]!.id))
    expect(logs).toHaveLength(1) // replaced, not duplicated
    const expectedRows = await db.db.select().from(expectedRuns).where(eq(expectedRuns.identity, seeded.identity))
    expect(expectedRows).toHaveLength(1)
    expect(expectedRows[0]!.state).toBe('received')
  })

  it('account scoping: device B ingesting the same clientId writes into B’s account, never A’s', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: INGEST,
      headers: withBearer(deviceB.token),
      payload: {
        entries: [runResultEntry({ runId: 'run-B', workflowClientId: 'wf-1', workflowName: 'B workflow' })],
      },
    })
    expect(res.statusCode).toBe(200)

    // Two workflow rows with clientId wf-1 exist — one per account.
    const wfRows = await db.db.select().from(workflows).where(eq(workflows.clientId, 'wf-1'))
    expect(wfRows).toHaveLength(2)
    expect(new Set(wfRows.map((row) => row.accountId)).size).toBe(2)
    // The run landed on B's device, in B's account.
    const [runB] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-B'))
    const [deviceBRow] = await db.db.select().from(devices).where(eq(devices.id, runB!.deviceId))
    expect(deviceBRow!.accountId).not.toBe(accountA.userId)
    expect(runB!.workflowId).toBe(wfRows.find((row) => row.accountId === deviceBRow!.accountId)!.id)
    // A's own wf-1 run (if any) is untouched — A has no run with B's id.
    const foreign = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-B'))
    expect(foreign).toHaveLength(1)
  })
})

describe.skipIf(!hasTestDatabase)('ingest email job seam (direct boss, no workers)', () => {
  let db: TestDatabase
  let jobs: JobsHandle
  let device: { id: string; accountId: string; name: string }

  beforeAll(async () => {
    db = await createTestDatabase('ingest_jobs')
    jobs = await startJobs(db.url, (err) => console.error(err))
    const accountId = await insertBareUser(db, 'jobs@example.com')
    const deviceId = await insertBareDevice(db, accountId)
    device = { id: deviceId, accountId, name: 'Browser extension' }
  })

  afterAll(async () => {
    await jobs.close()
    await db.teardown()
  })

  async function queuedJobs(): Promise<Array<{ key: string | null; data: Record<string, unknown> }>> {
    const found = await jobs.boss.findJobs<{
      dedupeKey?: string
      kind?: string
      runId?: string
      sites?: string[]
      extId?: string
      accountId?: string
    }>(QUEUES.email, {})
    return found.map((job) => ({
      key: (job as unknown as { singletonKey?: string }).singletonKey ?? null,
      data: job.data as Record<string, unknown>,
    }))
  }

  it('enqueues the pinned payloads: kinds, runId, sites, extId and dedupeKeys', async () => {
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({
          id: 'j1',
          runId: 'run-notice-me',
          workflowClientId: 'wf-j',
          workflowName: 'J',
          status: 'succeeded',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          noticeWanted: true,
        }),
        runResultEntry({
          id: 'j2',
          runId: 'run-failed',
          workflowClientId: 'wf-j',
          workflowName: 'J',
          status: 'failed-and-notified',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          noticeWanted: true,
        }),
        runResultEntry({
          id: 'j3',
          runId: 'run-silent',
          workflowClientId: 'wf-j',
          workflowName: 'J',
          status: 'succeeded',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          noticeWanted: false,
        }),
        runResultEntry({
          id: 'j4',
          runId: 'run-waiting',
          workflowClientId: 'wf-j',
          workflowName: 'J',
          status: 'sign-in-requested',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          finishedAt: null,
          noticeWanted: true,
        }),
        signInEmailEntry({
          id: 'entry-si',
          sites: ['https://bank.example'],
          reason: 'run',
          extId: 'ext-abc123',
        }),
        signInEmailEntry({
          id: 'entry-grouped',
          sites: ['https://news.example'],
          reason: 'early-check',
        }),
        signInEmailEntry({ id: 'entry-empty', sites: [], reason: 'run' }),
      ],
    })

    const jobList = await queuedJobs()
    const byKey = new Map(jobList.map((job) => [job.key, job.data]))

    // Terminal + noticeWanted → 'run-notice' with the STORED run uuid.
    const [noticeRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-notice-me'))
    expect(byKey.get(`notice:${noticeRun!.id}`)).toMatchObject({
      kind: 'run-notice',
      accountId: device.accountId,
      runId: noticeRun!.id,
    })
    // failed-and-notified → 'failure'.
    const [failedRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-failed'))
    expect(byKey.get(`notice:${failedRun!.id}`)).toMatchObject({
      kind: 'failure',
      accountId: device.accountId,
      runId: failedRun!.id,
    })
    // noticeWanted=false → none; waiting status → none.
    const [silentRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-silent'))
    expect(byKey.get(`notice:${silentRun!.id}`)).toBeUndefined()
    const [waitingRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-waiting'))
    expect(byKey.get(`notice:${waitingRun!.id}`)).toBeUndefined()
    expect(jobList.filter((job) => job.data.kind === 'run-notice' || job.data.kind === 'failure')).toHaveLength(2)

    // Sign-in entries: reason → kind, sites + extId carried, dedupeKey per entry id.
    expect(byKey.get('signin-email:entry-si')).toEqual({
      kind: 'sign-in',
      accountId: device.accountId,
      sites: ['https://bank.example'],
      extId: 'ext-abc123',
      dedupeKey: 'signin-email:entry-si',
    })
    expect(byKey.get('signin-email:entry-grouped')).toMatchObject({
      kind: 'grouped-sign-in',
      sites: ['https://news.example'],
    })
    // Empty sites → no job (the worker would reject it).
    expect(byKey.get('signin-email:entry-empty')).toBeUndefined()
    expect(jobList).toHaveLength(4)
  })

  it('an awaiting-device settle enqueues NO email even with noticeWanted (Device returns, no email)', async () => {
    // Seed an awaiting-device expected run the detector held while the
    // computer was off, then deliver its expired-missed through a live boss.
    const accountId = await insertBareUser(db, 'seam-await@example.com')
    const deviceId = await insertBareDevice(db, accountId)
    const [workflow] = await db.db
      .insert(workflows)
      .values({ accountId, clientId: 'wf-await-seam', name: 'Await seam workflow' })
      .returning({ id: workflows.id })
    const [registration] = await db.db
      .insert(scheduleRegistrations)
      .values({
        deviceId,
        workflowId: workflow!.id,
        trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' },
        workflowVersion: 1,
      })
      .returning({ id: scheduleRegistrations.id })
    await db.db.insert(expectedRuns).values({
      scheduleRegistrationId: registration!.id,
      workflowId: workflow!.id,
      deviceId,
      dueTime: new Date(DUE),
      identity: occurrenceIdentity('wf-await-seam', DUE),
      lateWindowEnd: new Date('2026-12-03T08:00:00.000Z'),
      state: 'awaiting-device',
    })

    // The queue already carries jobs from the test above — count relatively.
    const noticesBefore = (await queuedJobs()).filter(
      (job) => job.data.kind === 'run-notice' || job.data.kind === 'failure',
    ).length

    await applyIngestEntries(
      { db: db.db, boss: jobs.boss },
      { id: deviceId, accountId, name: 'Browser extension' },
      {
        entries: [
          runResultEntry({
            id: 'outbox-await',
            runId: 'run-await-seam',
            workflowClientId: 'wf-await-seam',
            workflowName: 'Await seam workflow',
            status: 'expired-missed',
            scheduledDueTime: DUE,
            noticeWanted: true,
          }),
        ],
      },
    )

    // The settle happened…
    const [expectedRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.identity, occurrenceIdentity('wf-await-seam', DUE)))
    expect(expectedRow!.state).toBe('received')
    // …and NOTHING was enqueued: no notice was ever sent for an awaiting run.
    const jobList = await queuedJobs()
    expect(jobList.filter((job) => job.data.kind === 'run-notice' || job.data.kind === 'failure')).toHaveLength(
      noticesBefore,
    )
  })

  it('re-delivery enqueues nothing new while jobs are queued or the notice marker is set', async () => {
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({
          id: 'r1',
          runId: 'run-requeue',
          workflowClientId: 'wf-rq',
          workflowName: 'RQ',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          noticeWanted: true,
        }),
      ],
    })
    const [runRow] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-requeue'))
    const noticeKey = `notice:${runRow!.id}`
    const countNoticeJobs = async (): Promise<number> => (await queuedJobs()).filter((job) => job.key === noticeKey).length

    expect(await countNoticeJobs()).toBe(1)

    // Same batch again while the first job is still queued → still ONE job.
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({
          id: 'r1',
          runId: 'run-requeue',
          workflowClientId: 'wf-rq',
          workflowName: 'RQ',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          noticeWanted: true,
        }),
      ],
    })
    expect(await countNoticeJobs()).toBe(1)

    // Simulate the worker having sent the notice (runs.noticeSentAt marker —
    // the email worker owns this write): re-delivery must enqueue nothing.
    await db.db.update(runs).set({ noticeSentAt: new Date() }).where(eq(runs.id, runRow!.id))
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({
          id: 'r1',
          runId: 'run-requeue',
          workflowClientId: 'wf-rq',
          workflowName: 'RQ',
          scheduledDueTime: null,
          triggerKind: 'on-demand',
          noticeWanted: true,
        }),
      ],
    })
    expect(await countNoticeJobs()).toBe(1)
  })
})
