import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { buildTestEnv } from './helpers/test-app.js'
import { createVerifiedAccount } from './helpers/sync-fixtures.js'
import { buildApp, type AppHandle } from '../src/server.js'
import { AUTH_RATE_LIMIT_RULES } from '../src/auth/auth.js'
import { cookieHeaderFrom } from './helpers/test-app.js'

/**
 * Better-auth abuse limits per REAL client (change harden-for-public-launch,
 * task 3.3): sign-in, password reset, two-factor verification and
 * verification-email resend each refuse a client past its limit — and the
 * client address is Fastify's TRUST_PROXY resolution (design decision 5),
 * so two clients behind ONE trusted edge are limited independently while a
 * single client cannot buy fresh attempts by renaming itself.
 *
 * The rules tested here mirror the PINNED production numbers
 * (AUTH_RATE_LIMIT_RULES) but use 1-second windows and distinct
 * per-test client IPs, because better-auth's limit store is the
 * module-level memory store shared by every app instance in this worker.
 */

/** Injected rules: the pinned paths, tiny windows for fast tests. */
const TEST_RULES = Object.fromEntries(
  Object.entries(AUTH_RATE_LIMIT_RULES).map(([path, rule]) => [path, { window: 1, max: rule.max }]),
) as typeof AUTH_RATE_LIMIT_RULES

/** Builds the app WITH the limiter on and the trusted proxy of production. */
async function buildRateLimitedApp(db: TestDatabase): Promise<AppHandle> {
  return buildApp({
    envSource: buildTestEnv(db, { TRUST_PROXY: '127.0.0.1' }),
    authRateLimit: true,
    authRateLimitRules: TEST_RULES,
  })
}

/** A request as the given client behind the trusted edge (nginx/Cloudflare). */
function fromClient(ip: string): Record<string, string> {
  return { 'x-forwarded-for': `${ip}, 127.0.0.1` }
}

describe.skipIf(!hasTestDatabase)('auth abuse limits key on the real client (task 3.3)', () => {
  let db: TestDatabase
  let app: AppHandle
  let email: string

  beforeAll(async () => {
    db = await createTestDatabase('auth_rate_limit')
    app = await buildRateLimitedApp(db)
    const account = await createVerifiedAccount(app as never, db, 'limit-user@example.com')
    email = account.email
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  it('sign-in refuses a client past 5 attempts per minute (the pinned rule)', async () => {
    // The pinned production rule, cited by the review doc.
    expect(AUTH_RATE_LIMIT_RULES['/sign-in/email']).toEqual({ window: 60, max: 5 })
    const client = `203.0.113.${randomUUID().slice(0, 8).replaceAll(/[^0-9]/g, '').slice(0, 2).padStart(2, '1') || '11'}`
    let lastStatus = 0
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const res = await app.app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/email',
        headers: fromClient(client),
        payload: { email, password: 'wrong-password-1' },
      })
      lastStatus = res.statusCode
    }
    expect(lastStatus).toBe(401) // wrong password, still within the limit
    const sixth = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: fromClient(client),
      payload: { email, password: 'wrong-password-1' },
    })
    expect(sixth.statusCode).toBe(429)
  })

  it('two clients behind one trusted edge are limited independently (the forwarded two-client test)', async () => {
    // Client ONE exhausts the sign-in limit…
    const first = `198.51.100.21`
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await app.app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/email',
        headers: fromClient(first),
        payload: { email, password: 'wrong-password-1' },
      })
    }
    const refused = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: fromClient(first),
      payload: { email, password: 'wrong-password-1' },
    })
    expect(refused.statusCode).toBe(429)
    // …while a SECOND client on the SAME edge signs in without a 429.
    const account2 = await createVerifiedAccount(app as never, db, 'limit-second@example.com')
    const second = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: fromClient('198.51.100.22'),
      payload: { email: account2.email, password: 'password-123456' },
    })
    expect(second.statusCode).toBe(200)

    // And a client cannot buy fresh attempts by claiming a different
    // X-Forwarded-For name: TRUST_PROXY=127.0.0.1 makes Fastify take the
    // RIGHT-MOST untrusted entry, so "spoofed, real" still resolves to the
    // real one. Self-contained: exhaust a fresh client, then immediately
    // spoof — the counter must still hold (requests run in-process, well
    // inside the injected window).
    const exhaustTarget = `198.51.100.23`
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await app.app.inject({
        method: 'POST',
        url: '/api/auth/sign-in/email',
        headers: fromClient(exhaustTarget),
        payload: { email, password: 'wrong-password-1' },
      })
    }
    const spoof = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: { 'x-forwarded-for': `9.9.9.9, ${exhaustTarget}` },
      payload: { email, password: 'wrong-password-1' },
    })
    expect(spoof.statusCode).toBe(429)
  })

  it('password reset is limited to 3 requests per 15 minutes per client (pinned rule)', async () => {
    expect(AUTH_RATE_LIMIT_RULES['/forget-password']).toEqual({ window: 900, max: 3 })
    const client = '203.0.114.31'
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await app.app.inject({
        method: 'POST',
        url: '/api/auth/forget-password',
        headers: fromClient(client),
        payload: { email, redirectTo: '/reset-password' },
      })
      // 200 (email sent), 400/404 (unknown user) — all are ATTEMPTS; none 429.
      expect([200, 400, 404]).toContain(res.statusCode)
    }
    const fourth = await app.app.inject({
      method: 'POST',
      url: '/api/auth/forget-password',
      headers: fromClient(client),
      payload: { email, redirectTo: '/reset-password' },
    })
    expect(fourth.statusCode).toBe(429)
  })

  it('verification-email resend is limited per client (pinned rule)', async () => {
    expect(AUTH_RATE_LIMIT_RULES['/send-verification-email']).toEqual({ window: 900, max: 3 })
    const client = '203.0.114.41'
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const res = await app.app.inject({
        method: 'POST',
        url: '/api/auth/send-verification-email',
        headers: fromClient(client),
        payload: { email, callbackURL: '/verified' },
      })
      expect([200, 400]).toContain(res.statusCode)
    }
    const fourth = await app.app.inject({
      method: 'POST',
      url: '/api/auth/send-verification-email',
      headers: fromClient(client),
      payload: { email, callbackURL: '/verified' },
    })
    expect(fourth.statusCode).toBe(429)
  })

  it('two-factor verification is limited per client (pinned rule)', async () => {
    expect(AUTH_RATE_LIMIT_RULES['/two-factor/*']).toEqual({ window: 300, max: 10 })
    // Enrol TOTP for the account (the auth-flow test's exact path).
    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      headers: fromClient('203.0.114.50'),
      payload: { email: 'limit-second@example.com', password: 'password-123456' },
    })
    expect(signIn.statusCode).toBe(200)
    const sessionCookie = cookieHeaderFrom(signIn)
    const enable = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/enable',
      headers: { cookie: sessionCookie, ...fromClient('203.0.114.50') },
      payload: { password: 'password-123456', method: 'totp' },
    })
    expect(enable.statusCode).toBe(200)

    const client = '203.0.114.51'
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const res = await app.app.inject({
        method: 'POST',
        url: '/api/auth/two-factor/verify-totp',
        headers: fromClient(client),
        payload: { code: '000000' },
      })
      // Wrong code = 401/400 (an attempt); never a 429 within the limit.
      expect([400, 401, 429]).toContain(res.statusCode)
      expect(res.statusCode).not.toBe(429)
    }
    const eleventh = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-totp',
      headers: fromClient(client),
      payload: { code: '000000' },
    })
    expect(eleventh.statusCode).toBe(429)
  })
})
