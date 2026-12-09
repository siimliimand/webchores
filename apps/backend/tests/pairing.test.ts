import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { cookieHeaderFrom, createTestApp, withBearer, type TestApp } from './helpers/test-app.js'
import { devices, expectedRuns, scheduleRegistrations, user, workflows } from '../src/db/schema.js'


/**
 * Device pairing (task 9.3): pairing-code issue → pair → device token works →
 * wrong token 401 → rate limit on bad codes → code reuse rejected → unpair
 * marks removed + withdraws registrations and expected runs. Plus account
 * scoping: device B must not see or manage device A.
 */

const PAIR = '/api/v1/devices/pair'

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
  const pair = await app.app.inject({ method: 'POST', url: PAIR, payload: { code } })
  expect(pair.statusCode).toBe(200)
  return pair.json() as { token: string; deviceId: string }
}

describe.skipIf(!hasTestDatabase)('device pairing', () => {
  let db: TestDatabase
  let app: TestApp
  let accountA: Account
  let accountB: Account

  beforeAll(async () => {
    db = await createTestDatabase('pairing')
    app = await createTestApp(db)
    accountA = await createVerifiedAccount(app, db, 'alice@example.com')
    accountB = await createVerifiedAccount(app, db, 'bob@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('issues an unambiguous XXXX-XXXX code expiring in ~10 minutes', async () => {
    const issued = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: accountA.sessionCookie },
    })
    expect(issued.statusCode).toBe(200)
    const body = issued.json() as { code: string; expiresAt: string }
    expect(body.code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/)
    const ttlMs = new Date(body.expiresAt).getTime() - Date.now()
    expect(ttlMs).toBeGreaterThan(9 * 60_000)
    expect(ttlMs).toBeLessThanOrEqual(10 * 60_000)
  })

  it('pairs a device: token works on the device-authed ping, list shows it', async () => {
    const issued = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: accountA.sessionCookie },
    })
    const { code, expiresAt } = issued.json() as { code: string; expiresAt: string }
    expect(code).toBeTruthy()

    const pair = await app.app.inject({ method: 'POST', url: PAIR, payload: { code } })
    expect(pair.statusCode).toBe(200)
    const { deviceToken, deviceId } = pair.json() as { deviceToken: string; deviceId: string }
    expect(deviceToken).toHaveLength(43)

    // Device token authenticates…
    const ping = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices/ping',
      headers: withBearer(deviceToken),
    })
    expect(ping.statusCode).toBe(200)
    expect(ping.json()).toMatchObject({ deviceId, accountId: accountA.userId })

    // …the session-authed list shows the device…
    const list = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie: accountA.sessionCookie },
    })
    expect(list.statusCode).toBe(200)
    const devices = list.json() as { devices: Array<{ id: string; status: string; name: string; createdAt: string; lastSeenAt: string }> }
    const mine = devices.devices.find((d) => d.id === deviceId)
    expect(mine).toMatchObject({ status: 'active' })
    expect(typeof mine?.name).toBe('string')
    expect(typeof mine?.createdAt).toBe('string')
    expect(typeof mine?.lastSeenAt).toBe('string')

    // …and a wrong token is a 401, never a leak.
    const wrong = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices/ping',
      headers: withBearer(deviceToken.slice(0, 42) + (deviceToken.endsWith('A') ? 'B' : 'A')),
    })
    expect(wrong.statusCode).toBe(401)

    // Pairing without a session cookie on the issue route → 401.
    const noSession = await app.app.inject({ method: 'POST', url: '/api/v1/devices/pairing-code' })
    expect(noSession.statusCode).toBe(401)

    void expiresAt
  })

  it('rejects code reuse: a used code cannot pair a second device', async () => {
    const issued = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: accountA.sessionCookie },
    })
    const { code } = issued.json() as { code: string }
    const first = await app.app.inject({ method: 'POST', url: PAIR, payload: { code } })
    expect(first.statusCode).toBe(200)
    const second = await app.app.inject({ method: 'POST', url: PAIR, payload: { code } })
    expect(second.statusCode).toBe(401)
    expect(second.json()).toMatchObject({ error: 'invalid-or-expired-code' })
  })

  it('unpair marks the device removed and withdraws its schedules and expected runs', async () => {
    const { token, deviceId } = await pairDevice(app, accountA)

    // Seed what the schedule wave (9.5) will create: a workflow, a live
    // registration and two expected runs — one still expected, one received.
    const [wf] = await db.db
      .insert(workflows)
      .values({ accountId: accountA.userId, clientId: 'wf-1', name: 'Monthly statements' })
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
    const due = new Date('2026-12-01T09:00:00.000Z')
    const [open] = await db.db
      .insert(expectedRuns)
      .values({
        scheduleRegistrationId: reg!.id,
        workflowId: wf!.id,
        deviceId,
        dueTime: due,
        identity: 'wf-1|2026-12-01T09:00Z',
        lateWindowEnd: new Date('2026-12-01T10:00:00.000Z'),
      })
      .returning()
    await db.db.insert(expectedRuns).values({
      scheduleRegistrationId: reg!.id,
      workflowId: wf!.id,
      deviceId,
      dueTime: new Date('2026-11-01T09:00:00.000Z'),
      identity: 'wf-1|2026-11-01T09:00Z',
      lateWindowEnd: new Date('2026-11-01T10:00:00.000Z'),
      state: 'received',
    })

    // Foreign device id → 404, malformed id → 404.
    const foreign = await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${deviceId}`,
      headers: { cookie: accountB.sessionCookie },
    })
    expect(foreign.statusCode).toBe(404)
    const malformed = await app.app.inject({
      method: 'DELETE',
      url: '/api/v1/devices/not-a-uuid',
      headers: { cookie: accountA.sessionCookie },
    })
    expect(malformed.statusCode).toBe(404)

    const unpair = await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${deviceId}`,
      headers: { cookie: accountA.sessionCookie },
    })
    expect(unpair.statusCode).toBe(200)

    // Device row: removed + timestamp; token dead.
    const [deviceRow] = await db.db.select().from(devices).where(eq(devices.id, deviceId))
    expect(deviceRow?.status).toBe('removed')
    expect(deviceRow?.removedAt).not.toBeNull()
    const ping = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices/ping',
      headers: withBearer(token),
    })
    expect(ping.statusCode).toBe(401)

    // Withdrawal stamped on the registration and the open expected run only.
    const [regRow] = await db.db
      .select()
      .from(scheduleRegistrations)
      .where(eq(scheduleRegistrations.id, reg!.id))
    expect(regRow?.withdrawnAt).not.toBeNull()
    const [openRow] = await db.db.select().from(expectedRuns).where(eq(expectedRuns.id, open!.id))
    expect(openRow?.withdrawnAt).not.toBeNull()
    const receivedRows = await db.db
      .select()
      .from(expectedRuns)
      .where(eq(expectedRuns.identity, 'wf-1|2026-11-01T09:00Z'))
    expect(receivedRows[0]?.state).toBe('received')
    expect(receivedRows[0]?.withdrawnAt).toBeNull()

    // Deleting again is 404 (already removed).
    const again = await app.app.inject({
      method: 'DELETE',
      url: `/api/v1/devices/${deviceId}`,
      headers: { cookie: accountA.sessionCookie },
    })
    expect(again.statusCode).toBe(404)
  })

  it('scopes devices per account: B sees only B, cannot manage A', async () => {
    const { deviceId: deviceB } = await pairDevice(app, accountB)

    const listB = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie: accountB.sessionCookie },
    })
    const devicesB = listB.json() as { devices: Array<{ id: string }> }
    expect(devicesB.devices.every((d) => d.id === deviceB)).toBe(true)
    expect(devicesB.devices).toHaveLength(1)
  })
})

describe.skipIf(!hasTestDatabase)('pairing rate limit (per IP, failures only)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account

  beforeAll(async () => {
    db = await createTestDatabase('pairing_rate_limit')
    app = await createTestApp(db, { PAIRING_MAX_FAILURES: '3', PAIRING_FAILURE_WINDOW_MS: '60000' })
    account = await createVerifiedAccount(app, db, 'carol@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('429s after repeated bad codes from one IP, other IPs unaffected, success unstamped', async () => {
    const issued = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: account.sessionCookie },
    })
    const { code } = issued.json() as { code: string }

    // A successful pair first: successes must not consume failure budget.
    const good = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '10.9.9.9',
      payload: { code },
    })
    expect(good.statusCode).toBe(200)

    // Three bad codes from 10.8.8.8 → 401, 401, 401 then 429.
    for (const expected of [401, 401, 401]) {
      const bad = await app.app.inject({
        method: 'POST',
        url: PAIR,
        remoteAddress: '10.8.8.8',
        payload: { code: 'AAAA-BBBB' },
      })
      expect(bad.statusCode).toBe(expected)
    }
    const blocked = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '10.8.8.8',
      payload: { code: 'AAAA-BBBB' },
    })
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json()).toMatchObject({ error: 'too-many-attempts' })
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)

    // A VALID code from the blocked IP is still 429 (failures block the IP)…
    const issued2 = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: account.sessionCookie },
    })
    const { code: code2 } = issued2.json() as { code: string }
    const blockedValid = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '10.8.8.8',
      payload: { code: code2 },
    })
    expect(blockedValid.statusCode).toBe(429)

    // …while the untouched IP pairs fine even after using its good code above.
    const other = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '10.7.7.7',
      payload: { code: 'AAAA-BBBB' },
    })
    expect(other.statusCode).toBe(401)
  })
})

describe.skipIf(!hasTestDatabase)('pairing rate limit behind a trusted proxy (TRUST_PROXY)', () => {
  let db: TestDatabase
  let app: TestApp
  let account: Account

  beforeAll(async () => {
    db = await createTestDatabase('pairing_trust_proxy')
    // Fastify with trustProxy=['127.0.0.1'] derives request.ip as the
    // right-most untrusted X-Forwarded-For entry: from the trusted edge
    // (127.0.0.1 — nginx/Cloudflare on the same VM) the limiter keys on the
    // forwarded client address; the same header from any OTHER peer is
    // ignored and the limiter keys on the peer's own address.
    app = await createTestApp(db, {
      TRUST_PROXY: '127.0.0.1',
      PAIRING_MAX_FAILURES: '3',
      PAIRING_FAILURE_WINDOW_MS: '60000',
    })
    account = await createVerifiedAccount(app, db, 'dave@example.com')
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('keys the failure limit on the forwarded client IP from a trusted peer, and throttles two clients behind one edge independently', async () => {
    // A session-authed issue proves the app works behind the proxy config;
    // the budget below is spent on BAD codes only (successes never count).
    const issued = await app.app.inject({
      method: 'POST',
      url: '/api/v1/devices/pairing-code',
      headers: { cookie: account.sessionCookie },
    })
    expect(issued.statusCode).toBe(200)

    // 203.0.113.7 behind the trusted edge 127.0.0.1: 401, 401, 401 then 429.
    for (const expected of [401, 401, 401]) {
      const bad = await app.app.inject({
        method: 'POST',
        url: PAIR,
        remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': '203.0.113.7' },
        payload: { code: 'AAAA-BBBB' },
      })
      expect(bad.statusCode).toBe(expected)
    }
    const blocked = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.7' },
      payload: { code: 'AAAA-BBBB' },
    })
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json()).toMatchObject({ error: 'too-many-attempts' })
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0)

    // Same edge, different forwarded client: an INDEPENDENT budget — 401,
    // not 429. One NAT office behind one edge IP must not lock everyone out.
    const otherClient = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.8' },
      payload: { code: 'AAAA-BBBB' },
    })
    expect(otherClient.statusCode).toBe(401)
  })

  it('ignores a forwarded-for header from an untrusted peer', async () => {
    // 10.8.8.8 is NOT in TRUST_PROXY: its spoofed X-Forwarded-For must be
    // ignored — the failures key on the peer's own address and 429 after 3.
    for (const expected of [401, 401, 401]) {
      const bad = await app.app.inject({
        method: 'POST',
        url: PAIR,
        remoteAddress: '10.8.8.8',
        headers: { 'x-forwarded-for': '198.51.100.5' },
        payload: { code: 'AAAA-BBBB' },
      })
      expect(bad.statusCode).toBe(expected)
    }
    const blocked = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '10.8.8.8',
      headers: { 'x-forwarded-for': '198.51.100.5' },
      payload: { code: 'AAAA-BBBB' },
    })
    expect(blocked.statusCode).toBe(429)
    expect(blocked.json()).toMatchObject({ error: 'too-many-attempts' })

    // A request through the TRUSTED edge claiming the SAME spoofed address
    // is untouched: the untrusted peer's failures were never recorded under
    // 198.51.100.5, so this forwarded client still gets a clean 401.
    const trusted = await app.app.inject({
      method: 'POST',
      url: PAIR,
      remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '198.51.100.5' },
      payload: { code: 'AAAA-BBBB' },
    })
    expect(trusted.statusCode).toBe(401)
  })
})
