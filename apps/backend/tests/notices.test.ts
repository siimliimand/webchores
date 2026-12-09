import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { QUEUES, startJobs, type JobsHandle } from '../src/boss.js'
import { runMissedRunDetection, type DetectorDeps } from '../src/jobs/detector.js'
import { missedRunDedupeKey } from '../src/jobs/payloads.js'
import { applyIngestEntries } from '../src/ingest/apply.js'
import { runs } from '../src/db/schema.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { insertBareDevice, insertBareUser, runResultEntry, signInEmailEntry, stepLog } from './helpers/sync-fixtures.js'
import { createExpectedRun, createJobAccount } from './helpers/jobs-fixtures.js'

/**
 * Notice rules (harden-run-correctness tasks 6.1 + 6.2, design decision 9):
 *
 * - SUCCESS notices are limited by default: the DEVICE counts successful runs
 *   per approved version and sends `noticeWanted: true` for the first two
 *   only (and for every run of a workflow where the user turned success
 *   notices on). The backend honors that flag per run — it deliberately does
 *   NOT duplicate the count (decision 9 assigns it to the device).
 * - FAILURE notices are ALWAYS sent: a failed-and-notified result emails even
 *   with `noticeWanted: false` (run-observability delta: "Failure, sign-in
 *   and missed-run notices MUST always be sent").
 * - SIGN-IN notices are unaffected: sign-in entries email regardless of any
 *   run flag.
 * - MISSED-RUN notices are unaffected: the detector emails from expected_runs
 *   alone; no device flag is consulted.
 */

describe.skipIf(!hasTestDatabase)('notice rules (success limit, always-sent failure/sign-in/missed-run)', () => {
  let db: TestDatabase
  let jobs: JobsHandle
  let device: { id: string; accountId: string; name: string }

  beforeAll(async () => {
    db = await createTestDatabase('notices')
    jobs = await startJobs(db.url, (err) => console.error(err))
    const accountId = await insertBareUser(db, 'notices@example.com')
    const deviceId = await insertBareDevice(db, accountId)
    device = { id: deviceId, accountId, name: 'Browser extension' }
  })

  afterAll(async () => {
    await jobs.close()
    await db.teardown()
  })

  async function queuedJobs(): Promise<Array<{ key: string | null; data: Record<string, unknown> }>> {
    const found = await jobs.boss.findJobs<{ dedupeKey?: string; kind?: string; runId?: string; sites?: string[] }>(QUEUES.email, {})
    return found.map((job) => ({
      key: (job as unknown as { singletonKey?: string }).singletonKey ?? null,
      data: job.data as Record<string, unknown>,
    }))
  }

  it('success notices: the device sends noticeWanted for the first two only — the backend emails exactly those (6.1)', async () => {
    // The device's decision-9 counting, as it arrives on the wire: runs 1–2
    // carry noticeWanted: true, run 3 (same approved version) does not.
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({ id: 'n-1', runId: 'run-succ-1', workflowClientId: 'wf-notice', workflowName: 'Daily statements', noticeWanted: true, log: [stepLog()] }),
        runResultEntry({ id: 'n-2', runId: 'run-succ-2', workflowClientId: 'wf-notice', workflowName: 'Daily statements', noticeWanted: true, log: [stepLog()] }),
        runResultEntry({ id: 'n-3', runId: 'run-succ-3', workflowClientId: 'wf-notice', workflowName: 'Daily statements', noticeWanted: false, log: [stepLog()] }),
      ],
    })

    const noticeJobs = (await queuedJobs()).filter((job) => job.data.kind === 'run-notice')
    expect(noticeJobs).toHaveLength(2)
    const [run1] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-succ-1'))
    const [run2] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-succ-2'))
    const [run3] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-succ-3'))
    const keyed = new Set(noticeJobs.map((job) => job.key))
    expect(keyed).toContain(`notice:${run1!.id}`)
    expect(keyed).toContain(`notice:${run2!.id}`)
    expect(keyed).not.toContain(`notice:${run3!.id}`)
    // The spec scenario "Daily job after two runs": no success email for the
    // third, but the run appears in the run history — the row exists.
    expect(run3).toBeDefined()
    expect(run3!.status).toBe('succeeded')
  })

  it('success notices turned on per workflow: the device keeps sending noticeWanted and the backend keeps honoring it (6.1)', async () => {
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({ id: 'n-4', runId: 'run-succ-4', workflowClientId: 'wf-notice', workflowName: 'Daily statements', noticeWanted: true, log: [stepLog()] }),
      ],
    })
    const [run4] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-succ-4'))
    const jobs4 = (await queuedJobs()).filter((job) => job.key === `notice:${run4!.id}`)
    expect(jobs4).toHaveLength(1)
    expect(jobs4[0]!.data).toMatchObject({ kind: 'run-notice', runId: run4!.id })
  })

  it('failure notices are ALWAYS sent — even with noticeWanted false (6.2)', async () => {
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({
          id: 'n-f1',
          runId: 'run-fail-quiet',
          workflowClientId: 'wf-notice',
          workflowName: 'Daily statements',
          status: 'failed-and-notified',
          noticeWanted: false,
          log: [stepLog({ status: 'failed', checks: [{ name: 'element-present', passed: false }], error: 'not visible' })],
        }),
        runResultEntry({
          id: 'n-f2',
          runId: 'run-fail-loud',
          workflowClientId: 'wf-notice',
          workflowName: 'Daily statements',
          status: 'failed-and-notified',
          noticeWanted: true,
          log: [stepLog({ status: 'failed' })],
        }),
      ],
    })
    const [quiet] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-fail-quiet'))
    const [loud] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-fail-loud'))
    const failureJobs = (await queuedJobs()).filter((job) => job.data.kind === 'failure')
    const keyed = new Set(failureJobs.map((job) => job.key))
    expect(keyed).toContain(`notice:${quiet!.id}`)
    expect(keyed).toContain(`notice:${loud!.id}`)
    for (const job of failureJobs) {
      expect(job.data).toMatchObject({ kind: 'failure', accountId: device.accountId })
    }
  })

  it('sign-in notices are unaffected — independent of any run notice flag (6.2)', async () => {
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        signInEmailEntry({ id: 'n-si-1', sites: ['https://bank.example'], reason: 'run' }),
        signInEmailEntry({ id: 'n-si-2', sites: ['https://news.example'], reason: 'early-check' }),
      ],
    })
    const signIns = (await queuedJobs()).filter((job) => job.data.kind === 'sign-in' || job.data.kind === 'grouped-sign-in')
    const keyed = new Map(signIns.map((job) => [job.key, job.data.kind]))
    expect(keyed.get('signin-email:n-si-1')).toBe('sign-in')
    expect(keyed.get('signin-email:n-si-2')).toBe('grouped-sign-in')
  })

  it('a failed run and a sign-in request in one batch produce both notices', async () => {
    await applyIngestEntries({ db: db.db, boss: jobs.boss }, device, {
      entries: [
        runResultEntry({
          id: 'n-mix-f',
          runId: 'run-mix-fail',
          workflowClientId: 'wf-notice',
          workflowName: 'Daily statements',
          status: 'failed-and-notified',
          noticeWanted: false,
          log: [stepLog({ status: 'failed' })],
        }),
        signInEmailEntry({ id: 'n-mix-si', sites: ['https://vault.example'], reason: 'run' }),
      ],
    })
    const [failRun] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'run-mix-fail'))
    const mixed = await queuedJobs()
    expect(mixed.find((job) => job.key === `notice:${failRun!.id}`)?.data.kind).toBe('failure')
    expect(mixed.find((job) => job.key === 'signin-email:n-mix-si')).toBeDefined()
  })

  it('missed-run notices are unaffected — the detector emails without consulting any device flag (6.2)', async () => {
    // Past its late window, device seen after the due time: the classic
    // missed-while-online case. The path never reads runs.notice_wanted.
    const account = await createJobAccount(db.db)
    const run = await createExpectedRun(db.db, account, {
      lateWindowEnd: new Date(Date.now() - 2 * 60 * 60 * 1000),
    })
    const deps: DetectorDeps = { db: db.db, boss: jobs.boss, alerts: { async alert() {} }, log: () => {} }
    const result = await runMissedRunDetection(deps, { graceMs: 60 * 1000 })

    expect(result.detected).toBe(1)
    expect(result.expectedRunIds).toContain(run.id)
    const notice = (await queuedJobs()).find((job) => job.key === missedRunDedupeKey(run.id))
    expect(notice).toBeDefined()
    expect(notice!.data).toMatchObject({ kind: 'missed-run', accountId: account.accountId })
  })
})
