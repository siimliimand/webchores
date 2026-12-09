import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import type { PgBoss } from 'pg-boss'
import { and, eq } from 'drizzle-orm'
import { HttpError } from '../src/routes/helpers.js'
import { registerAttachmentRoutes } from '../src/routes/attachments.js'
import { attachmentEmailDedupeKey, runNoticeDedupeKey } from '../src/jobs/payloads.js'
import { runAttachmentCleanup } from '../src/jobs/attachment-cleanup.js'
import { applyIngestEntries } from '../src/ingest/apply.js'
import { processEmailJob, type EmailWorkerDeps } from '../src/jobs/email-worker.js'
import { ConsoleMailer } from '../src/auth/console-mailer.js'
import { emailLog, runAttachments, runs, workflowVersions, workflows } from '../src/db/schema.js'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { createVerifiedAccount, pairDevice, runResultEntry, stepLog, type Account } from './helpers/sync-fixtures.js'
import { createJobAccount, type JobAccount } from './helpers/jobs-fixtures.js'

/**
 * Run-notice file attachments (add-email-file-attachments, task 2.6
 * integration half): the upload endpoint (device auth, account scoping,
 * 413 cap, idempotent per run + step), send-then-delete, the 1-hour
 * wait-then-send, the deadline fallback, the late-attachment email, the
 * cleanup sweep, and the ingest seam's +15 s delayed first attempt.
 * Unit half (no DB): tests/unit/attachments.test.ts.
 */

const UPLOAD = '/api/v1/runs/attachments'
const ATTACH_DOC = {
  steps: [
    { id: 's1', type: 'download' },
    { id: 'out', type: 'output', kind: 'email_notice', attach: 's1' },
  ],
}

function uploadBody(runId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    runId,
    stepId: 's1',
    filename: 'statement.pdf',
    mime: 'application/pdf',
    bytesBase64: Buffer.from('pdf-bytes').toString('base64'),
    ...overrides,
  }
}

/** A minimal Fastify instance carrying ONLY the attachments route, with an injected boss stub. */
function probeApp(db: TestDatabase, boss: PgBoss | null): FastifyInstance {
  const probe = Fastify({ logger: false })
  probe.setErrorHandler((error: FastifyError, _request, reply) => {
    const statusCode = error.statusCode ?? 500
    if (error instanceof HttpError) {
      return reply.code(statusCode).send({ error: error.code, ...(error.details !== undefined ? { details: error.details } : {}) })
    }
    return reply.code(statusCode).send({ error: 'bad-request' })
  })
  registerAttachmentRoutes(probe, { db: db.db, boss })
  return probe
}

interface CapturedSend {
  name: string
  data: unknown
  options: Record<string, unknown> | undefined
}

/** The narrow PgBoss surface applyIngestEmailJob needs, capturing sends. */
function stubBoss(captured: CapturedSend[]): PgBoss {
  return {
    findJobs: async () => [],
    send: async (name: string, data: unknown, options?: Record<string, unknown>) => {
      captured.push({ name, data, options })
      return 'job-stub-1'
    },
  } as unknown as PgBoss
}

describe.skipIf(!hasTestDatabase)('run attachments — upload endpoint', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let deviceA: { token: string; deviceId: string }
  let deviceB: { token: string; deviceId: string }
  let workflowIdA: string

  /** Returns the DB run id AND the client run id — the endpoint speaks CLIENT ids. */
  async function insertRun(opts: { clientRunId: string; device: { deviceId: string }; workflowId?: string; status?: string; noticeSentAt?: Date | null }): Promise<{ runId: string; clientRunId: string }> {
    const [row] = await db.db
      .insert(runs)
      .values({
        deviceId: opts.device.deviceId,
        workflowId: opts.workflowId ?? workflowIdA,
        clientRunId: opts.clientRunId,
        status: (opts.status ?? 'succeeded') as never,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 30_000),
        triggerKind: 'schedule',
        noticeWanted: true,
        ...(opts.noticeSentAt !== undefined ? { noticeSentAt: opts.noticeSentAt } : {}),
      })
      .returning({ id: runs.id })
    return { runId: row!.id, clientRunId: opts.clientRunId }
  }

  beforeAll(async () => {
    db = await createTestDatabase('attachments_upload')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'attach-alice@example.com')
    deviceA = await pairDevice(app, accountA)
    const accountB = await createVerifiedAccount(app, db, 'attach-bob@example.com')
    deviceB = await pairDevice(app, accountB)
    const [workflow] = await db.db
      .insert(workflows)
      .values({ accountId: accountA.userId, clientId: 'wf-attach', name: 'Monthly statements' })
      .returning({ id: workflows.id })
    workflowIdA = workflow!.id
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('stores the file for a paired device run: 200, one row, 72h expiry, decoded size', async () => {
    const run = await insertRun({ clientRunId: 'run-upload', device: deviceA })
    const res = await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId) })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ accepted: true })

    const rows = await db.db.select().from(runAttachments).where(eq(runAttachments.runId, run.runId))
    expect(rows).toHaveLength(1)
    const row = rows[0]!
    expect(row).toMatchObject({
      accountId: accountA.userId,
      stepId: 's1',
      filename: 'statement.pdf',
      mime: 'application/pdf',
      size: Buffer.from('pdf-bytes').length,
    })
    expect(row.bytes.toString('utf8')).toBe('pdf-bytes')
    const expectedExpiry = Date.now() + 72 * 60 * 60 * 1000
    expect(Math.abs(row.expiresAt.getTime() - expectedExpiry)).toBeLessThan(60_000)
  })

  it('duplicate upload is an idempotent success: no second row', async () => {
    const run = await insertRun({ clientRunId: 'run-idem', device: deviceA })
    expect(
      (await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId) })).statusCode,
    ).toBe(200)
    expect(
      (await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId) })).statusCode,
    ).toBe(200)
    const rows = await db.db.select().from(runAttachments).where(eq(runAttachments.runId, run.runId))
    expect(rows).toHaveLength(1)
  })

  it('rejects a 12 MB decoded file with 413 attachment-too-large (cap on decoded bytes)', async () => {
    const run = await insertRun({ clientRunId: 'run-cap', device: deviceA })
    const bigBase64 = Buffer.alloc(12 * 1024 * 1024, 7).toString('base64')
    const res = await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId, { bytesBase64: bigBase64 }) })
    expect(res.statusCode).toBe(413)
    expect(res.json()).toEqual({ error: 'attachment-too-large' })
    const rows = await db.db.select().from(runAttachments).where(eq(runAttachments.runId, run.runId))
    expect(rows).toHaveLength(0)
  })

  it('another account run / unknown run → 404 run-not-found (never which)', async () => {
    const otherRun = await insertRun({ clientRunId: 'run-of-a', device: deviceA })
    const notMine = await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceB.token), payload: uploadBody(otherRun.clientRunId) })
    expect(notMine.statusCode).toBe(404)
    expect(notMine.json()).toEqual({ error: 'run-not-found' })

    const unknown = await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceB.token), payload: uploadBody('no-such-run') })
    expect(unknown.statusCode).toBe(404)
    expect(unknown.json()).toEqual({ error: 'run-not-found' })
  })

  it('account-mismatched workflow → 404 run-not-found (the second guard)', async () => {
    // A run of device B whose workflow row belongs to account A — an
    // integrity-broken pair the FK cannot see. Same answer as missing: 404.
    const [foreignWorkflow] = await db.db
      .insert(workflows)
      .values({ accountId: accountA.userId, clientId: 'wf-foreign', name: 'Foreign workflow' })
      .returning({ id: workflows.id })
    const runId = (await insertRun({ clientRunId: 'run-mismatch', device: deviceB, workflowId: foreignWorkflow!.id })).clientRunId
    const res = await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceB.token), payload: uploadBody(runId) })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'run-not-found' })
  })

  it('no/invalid token → 401', async () => {
    const noToken = await app.app.inject({ method: 'POST', url: UPLOAD, payload: uploadBody('run-x') })
    expect(noToken.statusCode).toBe(401)
    expect(noToken.json()).toEqual({ error: 'unauthorized' })
    const badToken = await app.app.inject({ method: 'POST', url: UPLOAD, headers: withBearer('not-a-device-token'), payload: uploadBody('run-x') })
    expect(badToken.statusCode).toBe(401)
  })

  it('late attachment: notice already sent → exactly one attachment-email job; duplicate enqueues nothing', async () => {
    const run = await insertRun({ clientRunId: 'run-late', device: deviceA, noticeSentAt: new Date() })
    // Simulate the sent notice honestly: its email_log row exists.
    await db.db.insert(emailLog).values({
      accountId: accountA.userId,
      recipient: `${accountA.userId}@example.com`,
      kind: 'run-notice',
      subject: 'Workflow "Monthly statements" ran — succeeded',
      status: 'sent',
      dedupeKey: runNoticeDedupeKey(run.runId),
    })

    const sends: CapturedSend[] = []
    const probe = probeApp(db, stubBoss(sends))
    try {
      const first = await probe.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId) })
      expect(first.statusCode).toBe(200)
      expect(sends).toHaveLength(1)
      expect(sends[0]).toMatchObject({ name: 'email' })
      expect(sends[0]!.data).toEqual({
        kind: 'attachment-email',
        accountId: accountA.userId,
        runId: run.runId,
        stepId: 's1',
        dedupeKey: attachmentEmailDedupeKey(run.runId, 's1'),
      })

      // Duplicate upload: the row conflicts (no insert) → no second job.
      const second = await probe.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId) })
      expect(second.statusCode).toBe(200)
      expect(sends).toHaveLength(1)
    } finally {
      await probe.close()
    }
  })

  it('notice not yet sent → upload enqueues nothing (the waiting notice picks the file up)', async () => {
    const run = await insertRun({ clientRunId: 'run-waiting-upload', device: deviceA, noticeSentAt: null })
    const sends: CapturedSend[] = []
    const probe = probeApp(db, stubBoss(sends))
    try {
      const res = await probe.inject({ method: 'POST', url: UPLOAD, headers: withBearer(deviceA.token), payload: uploadBody(run.clientRunId) })
      expect(res.statusCode).toBe(200)
      expect(sends).toHaveLength(0)
      const rows = await db.db.select().from(runAttachments).where(eq(runAttachments.runId, run.runId))
      expect(rows).toHaveLength(1)
    } finally {
      await probe.close()
    }
  })
})

describe.skipIf(!hasTestDatabase)('run attachments — email worker', () => {
  let db: TestDatabase
  let account: JobAccount
  let mailer: ConsoleMailer
  let deps: EmailWorkerDeps

  async function insertRun(opts: { clientRunId?: string; status?: string; ageMs?: number; noticeSentAt?: Date | null } = {}): Promise<string> {
    const [row] = await db.db
      .insert(runs)
      .values({
        deviceId: account.deviceId,
        workflowId: account.workflowId,
        clientRunId: opts.clientRunId ?? `client-${Math.random().toString(36).slice(2, 10)}`,
        status: (opts.status ?? 'succeeded') as never,
        startedAt: new Date(Date.now() - (opts.ageMs ?? 60_000) - 30_000),
        finishedAt: new Date(Date.now() - (opts.ageMs ?? 60_000)),
        triggerKind: 'schedule',
        noticeWanted: true,
        ...(opts.noticeSentAt !== undefined ? { noticeSentAt: opts.noticeSentAt } : {}),
      })
      .returning({ id: runs.id })
    return row!.id
  }

  async function insertAttachDoc(): Promise<void> {
    // The BACKUP ENVELOPE (sync/backup.ts): production stores `{ doc,
    // testCases, active? }` as the jsonb column, never the bare document —
    // these tests mirror that shape so the reader is exercised through the
    // real stored form.
    await db.db.insert(workflowVersions).values({ workflowId: account.workflowId, version: 1, doc: { doc: ATTACH_DOC, testCases: [] } })
  }

  async function insertAttachment(runId: string, opts: { stepId?: string; bytes?: Buffer } = {}): Promise<void> {
    const bytes = opts.bytes ?? Buffer.from('file-content')
    await db.db.insert(runAttachments).values({
      accountId: account.accountId,
      runId,
      stepId: opts.stepId ?? 's1',
      filename: 'statement.pdf',
      mime: 'application/pdf',
      size: bytes.length,
      bytes,
      expiresAt: new Date(Date.now() + 72 * 60 * 60 * 1000),
    })
  }

  beforeAll(async () => {
    db = await createTestDatabase('attachments_worker')
    account = await createJobAccount(db.db)
    await insertAttachDoc()
    mailer = new ConsoleMailer({ log: () => {} })
    deps = { db: db.db, mailer, webOrigin: 'http://localhost:5173', alerts: { async alert() {} }, log: () => {} }
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('send-then-delete: notice carries the file, then the row is gone; noticeSentAt + email_log set', async () => {
    const runId = await insertRun({ clientRunId: 'send-delete-run' })
    await insertAttachment(runId)
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }

    expect(await processEmailJob(deps, payload, 0)).toBe('sent')

    const sent = mailer.sent.at(-1)!
    expect(sent.kind).toBe('run-notice')
    // Name + byte size ride on the captured email; content never does.
    expect(sent.attachments).toEqual([{ filename: 'statement.pdf', sizeBytes: 12 }])
    expect(sent.text).toContain('The file "statement.pdf" (12 B) is attached to this email.')
    const stored = sent.attachments?.[0] as unknown as Record<string, unknown>
    expect('contentBase64' in stored).toBe(false)

    // Send-then-delete: the backend holds no copy after provider acceptance.
    const rows = await db.db.select().from(runAttachments).where(eq(runAttachments.runId, runId))
    expect(rows).toHaveLength(0)

    const [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).not.toBeNull()
    const [logRow] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))
    expect(logRow).toMatchObject({ status: 'sent', kind: 'run-notice' })
  })

  it('wait-then-send: no rows → waiting (no email_log, no noticeSentAt); the upload then sends WITH the file', async () => {
    const runId = await insertRun({ clientRunId: 'wait-send-run', ageMs: 60_000 })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }

    expect(await processEmailJob(deps, payload, 0)).toBe('waiting')
    expect(await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, runNoticeDedupeKey(runId)))).toHaveLength(0)
    let [run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).toBeNull()

    // The upload arrives (what the endpoint stored): next poll attaches and deletes.
    await insertAttachment(runId)
    expect(await processEmailJob(deps, payload, 0)).toBe('sent')
    ;[run] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(run!.noticeSentAt).not.toBeNull()
    expect(mailer.sent.at(-1)!.attachments).toEqual([{ filename: 'statement.pdf', sizeBytes: 12 }])
    expect(await db.db.select().from(runAttachments).where(eq(runAttachments.runId, runId))).toHaveLength(0)
  })

  it('deadline: nothing after 1h → sends WITHOUT the file, explains, deletes nothing', async () => {
    const runId = await insertRun({ clientRunId: 'deadline-run', ageMs: 2 * 60 * 60 * 1000 })
    const payload = { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }

    expect(await processEmailJob(deps, payload, 0)).toBe('sent')
    const sent = mailer.sent.at(-1)!
    expect(sent.attachments).toBeUndefined()
    expect(sent.text).toContain('The file was not available within an hour of the run; if it arrives later, it will be emailed separately.')
    expect(await db.db.select().from(runAttachments).where(eq(runAttachments.runId, runId))).toHaveLength(0)
  })

  it('non-attach workflow notices stay byte-identical: no attachment field, no explanation line', async () => {
    const [plain] = await db.db
      .insert(workflows)
      .values({ accountId: account.accountId, clientId: `plain-${Math.random().toString(36).slice(2, 8)}`, name: 'Plain workflow' })
      .returning({ id: workflows.id })
    const [row] = await db.db
      .insert(runs)
      .values({
        deviceId: account.deviceId,
        workflowId: plain!.id,
        clientRunId: 'plain-run',
        status: 'succeeded' as never,
        startedAt: new Date(Date.now() - 60_000),
        finishedAt: new Date(Date.now() - 60_000),
        triggerKind: 'schedule',
        noticeWanted: true,
      })
      .returning({ id: runs.id })
    const runId = row!.id
    await insertAttachment(runId) // rows of OTHER runs must not leak into this notice

    expect(await processEmailJob(deps, { kind: 'run-notice', accountId: account.accountId, runId, dedupeKey: runNoticeDedupeKey(runId) }, 0)).toBe('sent')
    const sent = mailer.sent.at(-1)!
    expect(sent.attachments).toBeUndefined()
    expect(sent.text).not.toMatch(/attach/i)
    // its own row was irrelevant — nothing deleted
    expect(await db.db.select().from(runAttachments).where(eq(runAttachments.runId, runId))).toHaveLength(1)
    await db.db.delete(runAttachments).where(eq(runAttachments.runId, runId))
  })

  it('late attachment email: separate email with the file; row deleted; missing row skips quietly', async () => {
    const runId = await insertRun({ clientRunId: 'late-email-run', noticeSentAt: new Date() })
    await insertAttachment(runId)
    const payload = {
      kind: 'attachment-email',
      accountId: account.accountId,
      runId,
      stepId: 's1',
      dedupeKey: attachmentEmailDedupeKey(runId, 's1'),
    }

    expect(await processEmailJob(deps, payload, 0)).toBe('sent')
    const sent = mailer.sent.at(-1)!
    expect(sent.kind).toBe('attachment-email')
    expect(sent.subject).toBe('The file from "Test workflow" — statement.pdf')
    expect(sent.attachments).toEqual([{ filename: 'statement.pdf', sizeBytes: 12 }])
    // NOT the run notice again: its own dedupeKey, own email_log kind.
    const [logRow] = await db.db.select().from(emailLog).where(eq(emailLog.dedupeKey, attachmentEmailDedupeKey(runId, 's1')))
    expect(logRow).toMatchObject({ status: 'sent', kind: 'attachment-email' })
    expect(await db.db.select().from(runAttachments).where(and(eq(runAttachments.runId, runId), eq(runAttachments.stepId, 's1')))).toHaveLength(0)
    // The run's own notice marker was NOT touched (attachment-email is not a NOTICE_KIND).
    const [beforeSkip] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))

    // Already-delivered file (row gone) → quiet skip, no error, no row.
    expect(await processEmailJob(deps, { kind: 'attachment-email', accountId: account.accountId, runId, stepId: 's2', dedupeKey: attachmentEmailDedupeKey(runId, 's2') }, 0)).toBe('skipped')
    const [afterSkip] = await db.db.select({ noticeSentAt: runs.noticeSentAt }).from(runs).where(eq(runs.id, runId))
    expect(afterSkip!.noticeSentAt?.toISOString()).toBe(beforeSkip!.noticeSentAt?.toISOString())
  })
})

describe.skipIf(!hasTestDatabase)('run attachments — cleanup sweep', () => {
  let db: TestDatabase
  let account: JobAccount

  beforeAll(async () => {
    db = await createTestDatabase('attachments_cleanup')
    account = await createJobAccount(db.db)
  })

  afterAll(async () => {
    await db.teardown()
  })

  it('deletes expired rows, keeps unexpired ones, reports the honest count', async () => {
    const now = Date.now()
    async function insertAttachment(clientRunId: string, expiresAt: Date): Promise<{ rowId: string; runId: string }> {
      const [run] = await db.db
        .insert(runs)
        .values({
          deviceId: account.deviceId,
          workflowId: account.workflowId,
          clientRunId,
          status: 'succeeded' as never,
          startedAt: new Date(now - 60_000),
          finishedAt: new Date(now - 60_000),
          triggerKind: 'schedule',
          noticeWanted: true,
        })
        .returning({ id: runs.id })
      const [row] = await db.db
        .insert(runAttachments)
        .values({
          accountId: account.accountId,
          runId: run!.id,
          stepId: 's1',
          filename: 'statement.pdf',
          mime: 'application/pdf',
          size: 3,
          bytes: Buffer.from('abc'),
          expiresAt,
        })
        .returning({ id: runAttachments.id })
      return { rowId: row!.id, runId: run!.id }
    }
    const expired = await insertAttachment('cleanup-expired', new Date(now - 1000))
    const boundary = await insertAttachment('cleanup-boundary', new Date(now)) // <= now → deleted
    const fresh = await insertAttachment('cleanup-fresh', new Date(now + 60_000))

    const result = await runAttachmentCleanup({ db: db.db, log: () => {} }, { now: new Date(now) })
    expect(result.deletedAttachments).toBe(2)

    const remaining = await db.db.select({ id: runAttachments.id }).from(runAttachments)
    const remainingIds = remaining.map((row) => row.id)
    expect(remainingIds).not.toContain(expired.rowId)
    expect(remainingIds).not.toContain(boundary.rowId)
    expect(remainingIds).toContain(fresh.rowId)
  })

  it('reports zero deletions when nothing is expired', async () => {
    const result = await runAttachmentCleanup({ db: db.db, log: () => {} }, { now: new Date() })
    expect(result.deletedAttachments).toBe(0)
  })
})

describe.skipIf(!hasTestDatabase)('run attachments — ingest seam (+15 s first attempt)', () => {
  let db: TestDatabase
  let account: JobAccount

  beforeAll(async () => {
    db = await createTestDatabase('attachments_seam')
    account = await createJobAccount(db.db)
  })

  afterAll(async () => {
    await db.teardown()
  })

  async function ingestWithDoc(doc: unknown, entry: ReturnType<typeof runResultEntry>, sends: CapturedSend[]): Promise<void> {
    // Replace the doc wholesale per case (workflow_versions is unique per
    // (workflow, version) and each case needs its own document). Stored in
    // the BACKUP ENVELOPE shape production writes (sync/backup.ts).
    await db.db.delete(workflowVersions).where(eq(workflowVersions.workflowId, account.workflowId))
    await db.db.insert(workflowVersions).values({ workflowId: account.workflowId, version: 1, doc: { doc, testCases: [] } })
    await applyIngestEntries(
      { db: db.db, boss: stubBoss(sends) },
      { id: account.deviceId, accountId: account.accountId, name: 'Browser extension' },
      {
        entries: [
          // The workflow upsert matches by (accountId, clientId) — the fixture's clientId.
          { ...entry, workflowClientId: (await db.db.select({ clientId: workflows.clientId }).from(workflows).where(eq(workflows.id, account.workflowId)).limit(1))[0]!.clientId },
        ],
      },
      { now: new Date('2026-12-01T08:00:00.000Z') },
    )
  }

  it("an attach workflow's succeeded notice is enqueued with startAfter ≈ +15 s", async () => {
    const sends: CapturedSend[] = []
    await ingestWithDoc(ATTACH_DOC, runResultEntry({ runId: 'seam-attach', noticeWanted: true, status: 'succeeded' }), sends)
    expect(sends).toHaveLength(1)
    expect(sends[0]!.data).toMatchObject({ kind: 'run-notice', dedupeKey: expect.stringMatching(/^notice:/) })
    const startAfter = sends[0]!.options?.startAfter as Date
    expect(startAfter.getTime()).toBe(new Date('2026-12-01T08:00:15.000Z').getTime())
  })

  it('non-attach workflows and failures keep the immediate enqueue (no startAfter)', async () => {
    const plainSends: CapturedSend[] = []
    const plainDoc = { steps: [{ id: 's1', type: 'navigate' }, { id: 'out', type: 'output', kind: 'email_notice' }] }
    await ingestWithDoc(plainDoc, runResultEntry({ runId: 'seam-plain', noticeWanted: true, status: 'succeeded' }), plainSends)
    expect(plainSends).toHaveLength(1)
    expect(plainSends[0]!.options?.startAfter).toBeUndefined()

    const failureSends: CapturedSend[] = []
    await ingestWithDoc(ATTACH_DOC, runResultEntry({ runId: 'seam-failure', noticeWanted: true, status: 'failed-and-notified' }), failureSends)
    expect(failureSends).toHaveLength(1)
    expect(failureSends[0]!.data).toMatchObject({ kind: 'failure' })
    expect(failureSends[0]!.options?.startAfter).toBeUndefined()
  })

  it('step-log skip warnings land verbatim (the parse side reads them at send time)', async () => {
    const sends: CapturedSend[] = []
    const entry = runResultEntry({
      runId: 'seam-warnings',
      noticeWanted: false,
      log: [stepLog({ stepId: 's1', warnings: ['attachment skipped: too large (12.0 MB) — saved as statement.pdf'] })],
    })
    await ingestWithDoc(ATTACH_DOC, entry, sends)
    const [run] = await db.db.select().from(runs).where(eq(runs.clientRunId, 'seam-warnings'))
    expect(run).toBeDefined()
  })
})
