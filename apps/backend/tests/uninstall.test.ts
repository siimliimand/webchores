import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { cookieHeaderFrom, createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { devices, expectedRuns, scheduleRegistrations, user, workflows } from '../src/db/schema.js'

/**
 * The uninstall capability route (task 9.12): GET /api/v1/devices/uninstall
 * ?token=<deviceToken>. The token ITSELF authorizes — at uninstall time the
 * extension's service worker is already gone, so no session and no bearer
 * plumbing remain; the capability URL Chrome opens is the only caller.
 *
 * Pins: valid token removes + withdraws (the exact unpair semantics via the
 * shared device-removal.ts), bad token 401 (+ rate limited like pairing),
 * already-removed idempotent 200 with the plain-text page, token dead after.
 */

const UNINSTALL = '/api/v1/devices/uninstall'

interface Account {
  email: string
  sessionCookie: string
  userId: string
}

async function createVerifiedAccount(app: TestApp, db: TestDatabase, email: string): Promise<Account> {
  const signUp = await app.app.inject({
    method: 'POST',
    url: '/api/auth/sign-up/email',
    payload: { name: email.split('@')[0] ?? 'user', email, password: 'password-123456' },
  })
  expect(signUp.statusCode).toBe(200)
  const mail = app.mailer.sent.filter((m) => m.kind === 'email-verification' && m.to === email).at(-1)
  const token = mail?.text.match(/Token: ([A-Za-z0-9_.-]+)/)?.[1]
  expect(token).toBeTruthy()
  const verify = await app.app.inject({
    method: 'GET',
    url: `/api/auth/verify-email?token=${encodeURIComponent(token!)}&callbackURL=${encodeURIComponent('/verified')}`,
  })
  expect([200, 302]).toContain(verify.statusCode)
  const signIn = await app.app.inject({
    method: 'POST',
    url: '/api/auth/sign-in/email',
    payload: { email, password: 'password-123456' },
  })
  expect(signIn.statusCode).toBe(200)
  const [row] = await db.db.select({ id: user.id }).from(user).where(eq(user.email, email))
  return { email, sessionCookie: cookieHeaderFrom(signIn), userId: row!.id }
}

async function pairDevice(app: TestApp, account: Account): Promise<{ token: string; deviceId: string }> {
  const issued = await app.app.inject({
    method: 'POST',
    url: '/api/v1/devices/pairing-code',
    headers: { cookie: account.sessionCookie },
  })
  expect(issued.statusCode).toBe(200)
  const { code } = issued.json() as { code: string }
  const pair = await app.app.inject({ method: 'POST', url: '/api/v1/devices/pair', payload: { code } })
  expect(pair.statusCode).toBe(200)
  // The pair route replies { deviceToken, deviceId }.
  const body = pair.json() as { deviceToken: string; deviceId: string }
  return { token: body.deviceToken, deviceId: body.deviceId }
}

describe.skipIf(!hasTestDatabase)('device uninstall capability route (task 9.12)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account

  beforeAll(async () => {
    db = await createTestDatabase('uninstall')
    app = await createTestApp(db)
    account = await createVerifiedAccount(app, db, 'uninstall@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('a valid capability token removes the device and withdraws its schedules + open expected runs', async () => {
    const { token, deviceId } = await pairDevice(app, account)

    // Seed the schedule wave's rows: a workflow, a live registration, one
    // open expected run and one already-received (history must survive).
    const [wf] = await db.db
      .insert(workflows)
      .values({ accountId: account.userId, clientId: 'wf-uninstall', name: 'Uninstalled monthly' })
      .returning()
    const [reg] = await db.db
      .insert(scheduleRegistrations)
      .values({
        deviceId,
        workflowId: wf!.id,
        trigger: { kind: 'cron', cron: '0 9 1 * *', timezone: 'UTC' },
        workflowVersion: 1,
      })
      .returning()
    const [open] = await db.db
      .insert(expectedRuns)
      .values({
        scheduleRegistrationId: reg!.id,
        workflowId: wf!.id,
        deviceId,
        dueTime: new Date('2026-12-01T09:00:00.000Z'),
        identity: 'wf-uninstall|2026-12-01T09:00Z',
        lateWindowEnd: new Date('2026-12-01T10:00:00.000Z'),
      })
      .returning()
    const [received] = await db.db
      .insert(expectedRuns)
      .values({
        scheduleRegistrationId: reg!.id,
        workflowId: wf!.id,
        deviceId,
        dueTime: new Date('2026-11-01T09:00:00.000Z'),
        identity: 'wf-uninstall|2026-11-01T09:00Z',
        lateWindowEnd: new Date('2026-11-01T10:00:00.000Z'),
        state: 'received',
      })
      .returning()

    const res = await app.app.inject({ method: 'GET', url: `${UNINSTALL}?token=${encodeURIComponent(token)}` })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/plain')
    expect(res.body).toContain('removed')

    // Same removal semantics as session unpair (device-removal.ts): device
    // row removed + timestamped, registrations and OPEN expected runs
    // withdrawn, received history untouched.
    const [deviceRow] = await db.db.select().from(devices).where(eq(devices.id, deviceId))
    expect(deviceRow?.status).toBe('removed')
    expect(deviceRow?.removedAt).not.toBeNull()
    const [regRow] = await db.db.select().from(scheduleRegistrations).where(eq(scheduleRegistrations.id, reg!.id))
    expect(regRow?.withdrawnAt).not.toBeNull()
    const [openRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.id, open!.id))
    expect(openRow?.withdrawnAt).not.toBeNull()
    const [receivedRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.id, received!.id))
    expect(receivedRow?.state).toBe('received')
    expect(receivedRow?.withdrawnAt).toBeNull()

    // The token is dead everywhere afterwards (hash lookup filters removed).
    const ping = await app.app.inject({ method: 'GET', url: '/api/v1/devices/ping', headers: withBearer(token) })
    expect(ping.statusCode).toBe(401)
  })

  it('is idempotent: a removed device re-answers the plain-text page with 200', async () => {
    const { token } = await pairDevice(app, account)
    const first = await app.app.inject({ method: 'GET', url: `${UNINSTALL}?token=${encodeURIComponent(token)}` })
    expect(first.statusCode).toBe(200)
    expect(first.body).not.toContain('already')

    // Re-open (Chrome may reopen / the user refreshes): still a polite page.
    const again = await app.app.inject({ method: 'GET', url: `${UNINSTALL}?token=${encodeURIComponent(token)}` })
    expect(again.statusCode).toBe(200)
    expect(again.headers['content-type']).toContain('text/plain')
    expect(again.body).toContain('already')
  })

  it('an unknown token is a JSON 401, not an oracle', async () => {
    const res = await app.app.inject({ method: 'GET', url: `${UNINSTALL}?token=${'A'.repeat(43)}` })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toEqual({ error: 'unauthorized' })
  })

  it('a malformed/missing token is 401 too', async () => {
    const malformed = await app.app.inject({ method: 'GET', url: `${UNINSTALL}?token=short` })
    expect(malformed.statusCode).toBe(401)
    const missing = await app.app.inject({ method: 'GET', url: UNINSTALL })
    expect(missing.statusCode).toBe(401)
  })
})

describe.skipIf(!hasTestDatabase)('uninstall rate limit (like pairing: failures only)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account

  beforeAll(async () => {
    db = await createTestDatabase('uninstall_rate_limit')
    app = await createTestApp(db, { PAIRING_MAX_FAILURES: '3', PAIRING_FAILURE_WINDOW_MS: '60000' })
    account = await createVerifiedAccount(app, db, 'uninstall-limit@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('429s after repeated bad tokens from one IP; a valid token still works before that', async () => {
    // A valid capability click from this IP: must not consume failure budget.
    const { token } = await pairDevice(app, account)
    const good = await app.app.inject({
      method: 'GET',
      url: `${UNINSTALL}?token=${encodeURIComponent(token)}`,
      remoteAddress: '10.2.3.4',
    })
    expect(good.statusCode).toBe(200)

    for (const expected of [401, 401, 401]) {
      const bad = await app.app.inject({
        method: 'GET',
        url: `${UNINSTALL}?token=${'B'.repeat(43)}`,
        remoteAddress: '10.5.5.5',
      })
      expect(bad.statusCode).toBe(expected)
    }
    const blocked = await app.app.inject({
      method: 'GET',
      url: `${UNINSTALL}?token=${'B'.repeat(43)}`,
      remoteAddress: '10.5.5.5',
    })
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json()).toMatchObject({ error: 'too-many-attempts' })
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)
  })
})
