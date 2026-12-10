import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { cookieHeaderFrom, createTestApp, withBearer, type TestApp } from './helpers/test-app.js'


/**
 * Pinned API contract (extension wave builds against this EXACTLY): route
 * paths, auth modes, payload validation, error shapes. Ingest/sync handlers
 * are live since waves 9.4–9.6; deep behavior lives in the dedicated
 * ingest.test.ts / sync-*.test.ts / workflows-read.test.ts files.
 */

const email = 'contract@example.com'
const password = 'password-123456'

const runResultEntry = {
  id: 'outbox-1',
  kind: 'run-result' as const,
  runId: 'run-1',
  workflowClientId: 'wf-1',
  workflowName: 'Monthly statements',
  status: 'succeeded' as const,
  startedAt: '2026-11-26T09:00:00.000Z',
  finishedAt: '2026-11-26T09:01:30.000Z',
  scheduledDueTime: '2026-11-26T09:00:00.000Z',
  triggerKind: 'schedule' as const,
  noticeWanted: true,
  log: [
    {
      stepId: 's1',
      type: 'navigate',
      status: 'succeeded',
      startedAt: '2026-11-26T09:00:00.000Z',
      finishedAt: '2026-11-26T09:00:02.000Z',
      locatorMatched: null,
      checks: [{ name: 'expected-page', passed: true, expected: 'Statements' }],
    },
    {
      stepId: 's2',
      type: 'click',
      status: 'failed',
      startedAt: '2026-11-26T09:00:02.000Z',
      finishedAt: '2026-11-26T09:00:05.000Z',
      locatorMatched: 'button:has-text("Download")',
      checks: [{ name: 'element-present', passed: false, expected: 'Download CSV' }],
      error: 'expected result not visible after 3000ms',
    },
  ],
}

const signInEmailEntry = {
  id: 'outbox-2',
  kind: 'sign-in-email' as const,
  payload: {
    sites: ['https://bank.example'],
    reason: 'run' as const,
    raisedAt: '2026-11-26T09:00:10.000Z',
  },
}

const schedulesBody = {
  schedules: [
    {
      workflowClientId: 'wf-1',
      workflowName: 'Monthly statements',
      // A real workflow-schema trigger (ScheduleTrigger) — the shape the
      // extension sends verbatim from the document.
      trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'Europe/Berlin', lateRunHours: 6 },
      workflowVersion: 3,
    },
  ],
  withdrawn: ['wf-9'],
}

const backupBody = {
  workflows: [
    {
      clientId: 'wf-1',
      name: 'Monthly statements',
      versions: {
        '2': { schemaVersion: 1, name: 'Monthly statements', trigger: schedulesBody.schedules[0]!.trigger, steps: [] },
        '3': { schemaVersion: 1, name: 'Monthly statements', trigger: schedulesBody.schedules[0]!.trigger, steps: [] },
      },
      activeVersion: 3,
      approvals: { '3': { approvedAt: '2026-11-26T08:00:00.000Z' } },
      testCases: [{ name: 'demo', steps: [] }],
    },
  ],
}
describe.skipIf(!hasTestDatabase)('pinned API contract', () => {
  let db: TestDatabase
  let app: TestApp
  let sessionCookie: string
  let deviceToken: string

  beforeAll(async () => {
    db = await createTestDatabase('contract')
    app = await createTestApp(db)

    const signUp = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      payload: { name: 'Contract', email, password },
    })
    expect(signUp.statusCode).toBe(200)
    const mail = app.mailer.sent.filter((m) => m.kind === 'email-verification').at(-1)
    const token = mail?.text.match(/Token: ([A-Za-z0-9_.-]+)/)?.[1]
    expect(token).toBeTruthy()
    await app.app.inject({
      method: 'GET',
      url: `/api/auth/verify-email?token=${encodeURIComponent(token!)}&callbackURL=${encodeURIComponent('/v')}`,
    })
    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password },
    })
    expect(signIn.statusCode).toBe(200)
    sessionCookie = cookieHeaderFrom(signIn)

    const issued = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: sessionCookie },
    })
    const { code } = issued.json() as { code: string }
    const pair = await app.app.inject({ method: 'POST', url: '/api/v1/devices/pair', payload: { code } })
    deviceToken = (pair.json() as { deviceToken: string }).deviceToken
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('health is public', async () => {
    const res = await app.app.inject({ method: 'GET', url: '/api/v1/health' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ ok: true })
  })

  it('unknown routes are JSON 404', async () => {
    const res = await app.app.inject({ method: 'GET', url: '/api/v1/nope' })
    expect(res.statusCode).toBe(404)
    expect(res.json()).toEqual({ error: 'not-found' })
  })

  it('ingest: device auth required, valid union payloads accepted ({ accepted: n })', async () => {
    const unauthed = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      payload: { entries: [runResultEntry] },
    })
    expect(unauthed.statusCode).toBe(401)

    const noBody = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(deviceToken),
    })
    expect(noBody.statusCode).toBe(400)
    expect(noBody.json().error).toBe('validation-error')

    for (const entry of [runResultEntry, { ...runResultEntry, kind: undefined }, signInEmailEntry]) {
      const res = await app.app.inject({
        method: 'POST',
        url: '/api/v1/ingest',
        headers: withBearer(deviceToken),
        payload: { entries: [entry] },
      })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ accepted: 1 })
    }

    // add-readiness-check (task 2.2): the item step's `succeed_empty` ending
    // logs `outcome: 'nothing-found'` on its step-log entry — doc-derived,
    // never page content, so the wire accepts it like `warnings`.
    const nothingFound = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(deviceToken),
      payload: { entries: [{ ...runResultEntry, log: [{ ...runResultEntry.log[0]!, outcome: 'nothing-found' }] }] },
    })
    expect(nothingFound.statusCode).toBe(200)
    expect(nothingFound.json()).toEqual({ accepted: 1 })
  })

  it('ingest rejects malformed entries (contract drift surfaces as 400)', async () => {
    const badStatus = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(deviceToken),
      payload: { entries: [{ ...runResultEntry, status: 'totally-fine-i-promise' }] },
    })
    expect(badStatus.statusCode).toBe(400)

    const pageContentLeak = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(deviceToken),
      payload: { entries: [{ ...runResultEntry, log: [{ ...runResultEntry.log[0]!, html: '<html/>' }] }] },
    })
    expect(pageContentLeak.statusCode).toBe(400)

    const badSignIn = await app.app.inject({
      method: 'POST',
      url: '/api/v1/ingest',
      headers: withBearer(deviceToken),
      payload: {
        entries: [{ ...signInEmailEntry, payload: { ...signInEmailEntry.payload, reason: 'because' } }],
      },
    })
    expect(badSignIn.statusCode).toBe(400)
  })

  it('sync/schedules: validation on, full-state replace accepted', async () => {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/schedules',
      headers: withBearer(deviceToken),
      payload: schedulesBody,
    })
    expect(res.statusCode).toBe(200)
    // withdrawnWorkflows (harden-run-correctness): the workflows withdrawn
    // from THIS device by ownership moves — empty for this device here.
    expect(res.json()).toEqual({ ok: true, withdrawnWorkflows: [] })

    const bad = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/schedules',
      headers: withBearer(deviceToken),
      payload: { schedules: [{ workflowClientId: 'wf-1', trigger: {} }] }, // name + version missing
    })
    expect(bad.statusCode).toBe(400)
    expect(bad.json().details.issues.length).toBeGreaterThan(0)

    // An invalid trigger shape (the backend must interpret it) is a 400.
    const badTrigger = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/schedules',
      headers: withBearer(deviceToken),
      payload: {
        schedules: [{ workflowClientId: 'wf-1', workflowName: 'x', trigger: { kind: 'cron', cron: '0 9 1 * *' }, workflowVersion: 1 }],
        withdrawn: [],
      },
    })
    expect(badTrigger.statusCode).toBe(400)
  })

  it('sync/backup: validation on, full-state replace + restore payload (POST + GET)', async () => {
    const post = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceToken),
      payload: backupBody,
    })
    expect(post.statusCode).toBe(200)
    expect(post.json()).toEqual({ ok: true })

    const get = await app.app.inject({
      method: 'GET',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceToken),
    })
    expect(get.statusCode).toBe(200)
    const payload = get.json() as { workflows: Array<Record<string, unknown>> }
    expect(payload.workflows).toHaveLength(1)
    expect(payload.workflows[0]!.clientId).toBe('wf-1')
    expect(payload.workflows[0]!.activeVersion).toBe(3)
    // Approvals come back as METADATA ({ approvedAt }); the restoring device
    // decides approval (restored versions arrive unapproved on a new device).
    expect(payload.workflows[0]!.approvals).toEqual({ '3': { approvedAt: '2026-11-26T08:00:00.000Z' } })

    const bad = await app.app.inject({
      method: 'POST',
      url: '/api/v1/sync/backup',
      headers: withBearer(deviceToken),
      payload: { workflows: [{ clientId: 'wf-1', name: 'x', versions: {}, activeVersion: null, approvals: 'nope', testCases: [] }] },
    })
    expect(bad.statusCode).toBe(400)
  })

  it('session-authed routes reject device tokens and vice versa', async () => {
    const deviceOnSession = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: withBearer(deviceToken),
    })
    expect(deviceOnSession.statusCode).toBe(401)

    const sessionOnDevice = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices/ping',
      headers: { cookie: sessionCookie },
    })
    expect(sessionOnDevice.statusCode).toBe(401)
  })
})
