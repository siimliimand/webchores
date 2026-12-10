import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { processEmailJob, type EmailWorkerDeps } from '../src/jobs/email-worker.js'
import { runChangeLinesCleanup } from '../src/jobs/change-lines-cleanup.js'
import { runAccountDeletion } from '../src/jobs/account-deletion.js'
import { streamAccountExport } from '../src/account/export.js'
import { ConsoleMailer } from '../src/auth/console-mailer.js'
import type { Mailer } from '../src/auth/mailer.js'
import { emailLog, runChangeLines, runs, stepLogs } from '../src/db/schema.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, type Account } from './helpers/sync-fixtures.js'
import { createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * Watch change lines (add-watch-workflows, task 4.3 integration half): the
 * ingest seam stores changeCount/baselineSavedCount/changeLines into
 * run_change_lines ONLY (never runs/step_logs — the core privacy
 * requirement), the wire caps (50 lines / 10 KB, device truncates, ingest
 * rejects overflow), the count-only and baseline notice wordings,
 * send-then-delete after the provider accepts the notice, the 72-hour
 * expiry sweep, and the account data-rights coverage (export includes the
 * rows, deletion removes them).
 */

const INGEST = '/api/v1/ingest'

/** The changed lines used across the suite — page-content-shaped text. */
const LINE_A = 'Alpha ordering opened at 09:12'
const LINE_B = 'Beta invoice 42 marked paid'

/** A watch entry's watch fields (count + the two lines). */
function watchFields(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { changeCount: 2, changeLines: [LINE_A, LINE_B], ...overrides }
}

/** A succeeded watch run-result entry with the given watch fields. */
function watchEntry(
  runId: string,
  watch: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return { ...runResultEntry({ runId, noticeWanted: true, status: 'succeeded' }), ...watch, ...overrides }
}

describe.skipIf(!hasTestDatabase)('watch change lines — ingest', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account
  let device: { token: string; deviceId: string }

  beforeAll(async () => {
    db = await createTestDatabase('watch_change_lines_ingest')
    app = await createTestApp(db)
    account = await createVerifiedAccount(app, db, 'watch-alice@example.com')
    device = await pairDevice(app, account)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  async function postEntry(entry: Record<string, unknown>): Promise<{ statusCode: number; json: () => { accepted?: number; error?: string } }> {
    const res = await app.app.inject({ method: 'POST', url: INGEST, headers: withBearer(device.token), payload: { entries: [entry] } })
    return { statusCode: res.statusCode, json: () => res.json() }
  }

  async function rowsFor(clientRunId: string): Promise<typeof runChangeLines.$inferSelect[]> {
    const [run] = await db.db.select({ id: runs.id }).from(runs).where(eq(runs.clientRunId, clientRunId))
    if (!run) return []
    return db.db.select().from(runChangeLines).where(eq(runChangeLines.runId, run.id))
  }

  it('stores changeCount + changeLines in run_change_lines with a 72h expiry — and the lines land NOWHERE in runs or step_logs', async () => {
    const res = await postEntry(watchEntry('watch-store', watchFields()))
    expect(res.statusCode).toBe(200)

    const rows = await rowsFor('watch-store')
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row.accountId).toBe(account.userId)
    expect(row.changeCount).toBe(2)
    expect(row.baselineSavedCount).toBeNull()
    expect(row.lines).toEqual([LINE_A, LINE_B])
    // Ingest + 72 h — the cleanup sweep's cutoff (decision 7).
    const expectedExpiry = Date.now() + 72 * 60 * 60 * 1000
    expect(Math.abs(row.expiresAt.getTime() - expectedExpiry)).toBeLessThan(60_000)

    // The core privacy requirement: the changed lines are NEVER copied into
    // the run history. Every runs + step_logs row of this account, serialised
    // whole, must not contain any of the line text (or the count as text —
    // runs carry notice_wanted, not changeCount).
    const runRows = await db.db.select().from(runs)
    const logRows = await db.db.select().from(stepLogs)
    const runBlob = JSON.stringify(runRows)
    const logBlob = JSON.stringify(logRows)
    expect(runBlob).not.toContain(LINE_A)
    expect(runBlob).not.toContain(LINE_B)
    expect(logBlob).not.toContain(LINE_A)
    expect(logBlob).not.toContain(LINE_B)
  })

  it('baseline check: baselineSavedCount stored, changeCount 0, no lines', async () => {
    const res = await postEntry(watchEntry('watch-baseline', watchFields({ changeCount: 0, changeLines: undefined, baselineSavedCount: 7 })))
    expect(res.statusCode).toBe(200)

    const rows = await rowsFor('watch-baseline')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ changeCount: 0, baselineSavedCount: 7, lines: null })
  })

  it('count-only watch result (no changeLines) → row with lines null', async () => {
    const res = await postEntry(watchEntry('watch-count-only', { changeCount: 3 }))
    expect(res.statusCode).toBe(200)
    const rows = await rowsFor('watch-count-only')
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ changeCount: 3, baselineSavedCount: null, lines: null })
  })

  it('re-delivery of the same clientRunId updates the row in place (no duplicate)', async () => {
    expect((await postEntry(watchEntry('watch-redeliver', watchFields({ changeCount: 1 })))).statusCode).toBe(200)
    expect(
      (await postEntry(watchEntry('watch-redeliver', watchFields({ changeCount: 4 })))).statusCode,
    ).toBe(200)
    const rows = await rowsFor('watch-redeliver')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.changeCount).toBe(4) // last write wins, like the runs upsert
  })

  it('a run result without watch fields stores no row (not a watch result)', async () => {
    const res = await postEntry(runResultEntry({ runId: 'watch-plain' }))
    expect(res.statusCode).toBe(200)
    expect(await rowsFor('watch-plain')).toHaveLength(0)
  })

  it('rejects changeLines overflow with 400 — 51 lines, and over 10 KB total', async () => {
    const fiftyOne = Array.from({ length: 51 }, (_, i) => `line-${i}`)
    const tooMany = await postEntry(watchEntry('watch-cap-lines', watchFields({ changeLines: fiftyOne })))
    expect(tooMany.statusCode).toBe(400)

    const bigLines = [Buffer.alloc(6 * 1024, 7).toString('utf8'), Buffer.alloc(6 * 1024, 7).toString('utf8')]
    const tooBig = await postEntry(watchEntry('watch-cap-bytes', watchFields({ changeLines: bigLines })))
    expect(tooBig.statusCode).toBe(400)

    // Exactly at the caps is valid: 50 lines, under 10 KB.
    const atCap = await postEntry(
      watchEntry('watch-at-cap', watchFields({ changeLines: Array.from({ length: 50 }, (_, i) => `line-${i}`) })),
    )
    expect(atCap.statusCode).toBe(200)

    // Nothing from the rejected entries landed.
    expect(await rowsFor('watch-cap-lines')).toHaveLength(0)
    expect(await rowsFor('watch-cap-bytes')).toHaveLength(0)
  })

  it('rejects contract drift with 400: changeLines without changeCount, baselineSavedCount on a non-succeeded run or with changes', async () => {
    const noCount = await postEntry(watchEntry('watch-drift-1', { changeLines: [LINE_A] }))
    expect(noCount.statusCode).toBe(400)

    const notSucceeded = await postEntry(
      watchEntry('watch-drift-2', watchFields({ changeCount: 0, changeLines: undefined, baselineSavedCount: 3 }), { status: 'failed-and-notified' }),
    )
    expect(notSucceeded.statusCode).toBe(400)

    const withChanges = await postEntry(
      watchEntry('watch-drift-3', watchFields({ baselineSavedCount: 3 })),
    )
    expect(withChanges.statusCode).toBe(400)

    expect(await rowsFor('watch-drift-1')).toHaveLength(0)
    expect(await rowsFor('watch-drift-2')).toHaveLength(0)
    expect(await rowsFor('watch-drift-3')).toHaveLength(0)
  })
})

/** A Mailer whose sends always fail (the provider refusing) — typed loosely. */
function failingMailer(): Mailer {
  return {
    send: async () => {
      throw new Error('postmark down')
    },
  }
}

describe.skipIf(!hasTestDatabase)('watch change lines — email worker (send-then-delete)', () => {
  let db: TestDatabase
  let account: JobAccount
  let mailer: ConsoleMailer
  let deps: EmailWorkerDeps

  async function insertRun(clientRunId: string): Promise<string> {
    const [row] = await db.db
      .insert(runs)
      .values({
        deviceId: account.deviceId,
        workflowId: account.workflowId,
        clientRunId,
        status: 'succeeded' as never,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 30_000),
        triggerKind: 'schedule',
        noticeWanted: true,
      })
      .returning({ id: runs.id })
    return row!.id
  }

  async function insertChangeRow(
    runId: string,
    values: { changeCount: number; baselineSavedCount?: number; lines?: string[] },
  ): Promise<void> {
    await db.db.insert(runChangeLines).values({
      accountId: account.accountId,
      runId,
      changeCount: values.changeCount,
      baselineSavedCount: values.baselineSavedCount ?? null,
      lines: values.lines ?? null,
      expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
    })
  }

  beforeAll(async () => {
    db = await createTestDatabase('watch_change_lines_worker')
    account = await createJobAccount(db.db)
    mailer = new ConsoleMailer({ log: () => {} })
    deps = { db: db.db, mailer, webOrigin: 'http://localhost:5173', alerts: { async alert() {} }, log: () => {} }
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('notice with lines: count + the lines ride the email, then the row is gone (send-then-delete)', async () => {
    const runId = await insertRun('send-delete')
    await insertChangeRow(runId, { changeCount: 2, lines: [LINE_A, LINE_B] })

    expect(await processEmailJob(deps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: `notice:${runId}` }, 0)).toBe('sent')

    const sent = mailer.sent.at(-1)!
    // Count line in the existing sentence style, then each changed line.
    expect(sent.text).toContain(`2 new items on "Test workflow".`)
    expect(sent.text).toContain(`- ${LINE_A}`)
    expect(sent.text).toContain(`- ${LINE_B}`)

    // Provider accepted → the backend holds no copy of the lines.
    const rows = await db.db.select().from(runChangeLines).where(eq(runChangeLines.runId, runId))
    expect(rows).toHaveLength(0)
    // The durable marker + the honest email_log row, as for every notice.
    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).not.toBeNull()
    const [logRow] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, `notice:${runId}`))
    expect(logRow).toMatchObject({ status: 'sent', kind: 'run-notice' })
  })

  it('baseline notice: the pinned "Baseline saved: N items." wording, then the row is gone', async () => {
    const runId = await insertRun('baseline-notice')
    await insertChangeRow(runId, { changeCount: 0, baselineSavedCount: 7 })

    expect(await processEmailJob(deps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: `notice:${runId}` }, 0)).toBe('sent')

    const sent = mailer.sent.at(-1)!
    expect(sent.text).toContain('Baseline saved: 7 items. You will hear about new ones.')
    expect(sent.text).not.toContain('new item')
    expect(await db.db.select().from(runChangeLines).where(eq(runChangeLines.runId, runId))).toHaveLength(0)
  })

  it('count-only notice: the count line, no line bullets; row deleted', async () => {
    const runId = await insertRun('count-only-notice')
    await insertChangeRow(runId, { changeCount: 3 })

    expect(await processEmailJob(deps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: `notice:${runId}` }, 0)).toBe('sent')

    const sent = mailer.sent.at(-1)!
    expect(sent.text).toContain(`3 new items on "Test workflow".`)
    expect(sent.text).not.toContain('- ')
    expect(await db.db.select().from(runChangeLines).where(eq(runChangeLines.runId, runId))).toHaveLength(0)
  })

  it('failed send keeps the row — the pg-boss retry re-attaches the lines', async () => {
    const runId = await insertRun('failed-send')
    await insertChangeRow(runId, { changeCount: 1, lines: [LINE_A] })
    const failingDeps: EmailWorkerDeps = { ...deps, mailer: failingMailer() }

    await expect(
      processEmailJob(failingDeps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: `notice:${runId}` }, 0),
    ).rejects.toThrow('postmark down')

    // Visibility beats delivery, and the lines survive for the retry.
    const [logRow] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, `notice:${runId}`))
    expect(logRow).toMatchObject({ status: 'failed' })
    const rows = await db.db.select().from(runChangeLines).where(eq(runChangeLines.runId, runId))
    expect(rows).toHaveLength(1)

    // The eventual retry on a healthy provider sends AND deletes.
    expect(await processEmailJob(deps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: `notice:${runId}` }, 1)).toBe('sent')
    expect(await db.db.select().from(runChangeLines).where(eq(runChangeLines.runId, runId))).toHaveLength(0)
  })

  it('a non-watch run notice composes exactly as before: no watch text, nothing to delete', async () => {
    const runId = await insertRun('plain-notice')
    expect(await processEmailJob(deps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: `notice:${runId}` }, 0)).toBe('sent')
    const sent = mailer.sent.at(-1)!
    expect(sent.text).not.toContain('new item')
    expect(sent.text).not.toContain('Baseline saved')
    expect(await db.db.select().from(runChangeLines)).toHaveLength(0)
  })
})

describe.skipIf(!hasTestDatabase)('watch change lines — expiry sweep', () => {
  let db: TestDatabase
  let account: JobAccount

  async function insertRow(clientRunId: string, expiresAt: Date): Promise<string> {
    const [run] = await db.db
      .insert(runs)
      .values({
        deviceId: account.deviceId,
        workflowId: account.workflowId,
        clientRunId,
        status: 'succeeded' as never,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 30_000),
        triggerKind: 'schedule',
        noticeWanted: true,
      })
      .returning({ id: runs.id })
    const [row] = await db.db
      .insert(runChangeLines)
      .values({
        accountId: account.accountId,
        runId: run!.id,
        changeCount: 1,
        lines: [clientRunId],
        expiresAt,
      })
      .returning({ id: runChangeLines.id })
    return row!.id
  }

  beforeAll(async () => {
    db = await createTestDatabase('watch_change_lines_cleanup')
    account = await createJobAccount(db.db)
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('deletes expired rows, keeps unexpired ones, reports the honest count', async () => {
    const now = Date.now()
    const expired = await insertRow('sweep-expired', new Date(now - 1000))
    const boundary = await insertRow('sweep-boundary', new Date(now)) // <= now → deleted
    const fresh = await insertRow('sweep-fresh', new Date(now + 60_000))

    const result = await runChangeLinesCleanup({ db: db.db, log: () => {} }, { now: new Date(now) })
    expect(result.deletedChangeLines).toBe(2)

    const remaining = await db.db.select({ id: runChangeLines.id }).from(runChangeLines)
    const remainingIds = remaining.map((row) => row.id)
    expect(remainingIds).not.toContain(expired)
    expect(remainingIds).not.toContain(boundary)
    expect(remainingIds).toContain(fresh)
  })

  it('reports zero deletions when nothing is expired', async () => {
    const result = await runChangeLinesCleanup({ db: db.db, log: () => {} }, { now: new Date() })
    expect(result.deletedChangeLines).toBe(0)
  })
})

describe.skipIf(!hasTestDatabase)('watch change lines — account data rights', () => {
  let db: TestDatabase
  let exporter: JobAccount
  let deleter: JobAccount

  async function insertRunWithChangeRow(acct: JobAccount, clientRunId: string): Promise<void> {
    const [run] = await db.db
      .insert(runs)
      .values({
        deviceId: acct.deviceId,
        workflowId: acct.workflowId,
        clientRunId,
        status: 'succeeded' as never,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 30_000),
        triggerKind: 'schedule',
        noticeWanted: true,
      })
      .returning({ id: runs.id })
    await db.db.insert(runChangeLines).values({
      accountId: acct.accountId,
      runId: run!.id,
      changeCount: 2,
      lines: [LINE_A, LINE_B],
      expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
    })
  }

  beforeAll(async () => {
    db = await createTestDatabase('watch_change_lines_rights')
    exporter = await createJobAccount(db.db)
    deleter = await createJobAccount(db.db)
    await insertRunWithChangeRow(exporter, 'rights-export-run')
    await insertRunWithChangeRow(deleter, 'rights-delete-run')
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('account export includes the run_change_lines rows (watchChanges section)', async () => {
    const chunks: string[] = []
    for await (const chunk of streamAccountExport({ db: db.db }, exporter.accountId)) {
      chunks.push(chunk)
    }
    const doc = JSON.parse(chunks.join('')) as { watchChanges?: unknown[] }
    expect(doc.watchChanges).toHaveLength(1)
    expect(doc.watchChanges![0]).toMatchObject({ changeCount: 2, lines: [LINE_A, LINE_B] })
    // Scoping: only the exporting account's row — never the other account's.
    expect(JSON.stringify(doc.watchChanges)).not.toContain('rights-delete-run')
  })

  it('account deletion removes the rows and reports the honest count', async () => {
    const result = await runAccountDeletion(
      { db: db.db, boss: null, log: () => {}, cancelAtProvider: async () => {} },
      { accountId: deleter.accountId, requestedVia: 'self' },
    )
    expect(result.userFound).toBe(true)
    expect(result.counts.runChangeLines).toBe(1)

    const remaining = await db.db.select().from(runChangeLines)
    expect(remaining).toHaveLength(1) // only the exporter account's row remains
    expect(remaining[0]!.accountId).toBe(exporter.accountId)
  })
})
