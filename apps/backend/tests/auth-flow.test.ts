import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabase, hasTestDatabase, type TestDatabase } from './helpers/test-db.js'
import { cookieHeaderFrom, createTestApp, type TestApp } from './helpers/test-app.js'


/**
 * Account lifecycle (task 9.2) over the real Better Auth integration:
 * sign-up → email verification (token captured from the console mailer) →
 * sign-in; password reset; TOTP enrolment, sign-in with TOTP and with a
 * backup code. Everything runs through HTTP via app.inject, so the Fastify
 * mounting of Better Auth is exercised too.
 */

describe.skipIf(!hasTestDatabase)('auth flows', () => {
  let db: TestDatabase
  let app: TestApp

  const email = 'ada@example.com'
  const password = 'correct-horse-battery'

  beforeAll(async () => {
    db = await createTestDatabase('auth_flow')
    app = await createTestApp(db)
  })

  afterAll(async () => {
    await app.close()
    await db.teardown()
  })

  async function signUp(user = { name: 'Ada', email, password }): Promise<string> {
    const res = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-up/email',
      payload: user,
    })
    expect(res.statusCode).toBe(200)
    return res.body
  }

  function verificationToken(kind: 'email-verification' | 'password-reset'): string {
    const sent = app.mailer.sent.filter((mail) => mail.kind === kind)
    expect(sent.length).toBeGreaterThan(0)
    const match = sent.at(-1)?.text.match(/Token: ([A-Za-z0-9_.-]+)/)
    expect(match, `expected a ${kind} token in the console mailer`).toBeTruthy()
    return match![1]!
  }

  it('sign-up requires email verification before sign-in works', async () => {
    await signUp()

    // The console mailer captured the verification email…
    const verificationMail = app.mailer.sent.find((mail) => mail.kind === 'email-verification')
    expect(verificationMail?.to).toBe(email)
    expect(verificationMail?.text).toContain('http://localhost:3000')

    // …and sign-in is refused until the token is used.
    const early = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password },
    })
    expect(early.statusCode).toBe(403)
  })

  it('verify-email (GET, like the email link) then sign-in yields a working session', async () => {
    const token = verificationToken('email-verification')
    const verified = await app.app.inject({
      method: 'GET',
      url: `/api/auth/verify-email?token=${encodeURIComponent(token)}&callbackURL=${encodeURIComponent('/verified')}`,
    })
    expect([200, 302]).toContain(verified.statusCode)

    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password },
    })
    expect(signIn.statusCode).toBe(200)
    const cookie = cookieHeaderFrom(signIn)
    expect(cookie).toContain('session_token')

    const devices = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie },
    })
    expect(devices.statusCode).toBe(200)
    expect(devices.json()).toEqual({ devices: [] })
  })

  it('password reset flow: request → reset → old password dead, new one works', async () => {
    const requested = await app.app.inject({
      method: 'POST',
      url: '/api/auth/request-password-reset',
      payload: { email, redirectTo: 'http://localhost:3000/reset' },
    })
    expect(requested.statusCode).toBe(200)

    const token = verificationToken('password-reset')
    const reset = await app.app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { token, newPassword: 'fresh-password-42' },
    })
    expect(reset.statusCode).toBe(200)

    const oldPw = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password },
    })
    expect(oldPw.statusCode).toBe(401)

    const newPw = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'fresh-password-42' },
    })
    expect(newPw.statusCode).toBe(200)
  })

  it('TOTP enrolment, sign-in with a TOTP code, and a backup code', async () => {
    // Sign in (current password) to get a session cookie.
    const signIn = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'fresh-password-42' },
    })
    expect(signIn.statusCode).toBe(200)
    const sessionCookie = cookieHeaderFrom(signIn)

    // Enrol: returns the otpauth URI (render as QR) + one-time backup codes.
    const enable = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/enable',
      headers: { cookie: sessionCookie },
      payload: { password: 'fresh-password-42', method: 'totp' },
    })
    expect(enable.statusCode).toBe(200)
    const { totpURI, backupCodes } = enable.json() as { totpURI: string; backupCodes: string[] }
    expect(totpURI).toMatch(/^otpauth:\/\/totp\//)
    expect(Array.isArray(backupCodes)).toBe(true)
    expect(backupCodes.length).toBeGreaterThanOrEqual(8)

    // Activate TOTP by verifying an enrolment code.
    const { secretFromTotpUri, totpCode } = await import('./helpers/totp.js')
    const secret = secretFromTotpUri(totpURI)
    const activate = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-totp',
      headers: { cookie: sessionCookie },
      payload: { code: totpCode(secret) },
    })
    expect(activate.statusCode).toBe(200)

    // Sign-in now returns a 2FA challenge instead of a session…
    const challenge = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'fresh-password-42' },
    })
    expect(challenge.statusCode).toBe(200)
    expect(challenge.json()).toMatchObject({ twoFactorRedirect: true })
    const challengeCookie = cookieHeaderFrom(challenge)

    // …and a wrong code grants nothing.
    const bad = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-totp',
      headers: { cookie: challengeCookie },
      payload: { code: '000000' },
    })
    expect(bad.statusCode).toBeGreaterThanOrEqual(400)
    const badSession = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie: cookieHeaderFrom(bad) || challengeCookie },
    })
    expect(badSession.statusCode).toBe(401)

    // …the correct code completes sign-in.
    const totp = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-totp',
      headers: { cookie: challengeCookie },
      payload: { code: totpCode(secret) },
    })
    expect(totp.statusCode).toBe(200)
    const totpSession = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie: cookieHeaderFrom(totp) },
    })
    expect(totpSession.statusCode).toBe(200)

    // A fresh challenge can also be completed with an unused backup code.
    const challenge2 = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'fresh-password-42' },
    })
    const backup = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-backup-code',
      headers: { cookie: cookieHeaderFrom(challenge2) },
      payload: { code: backupCodes[0] },
    })
    expect(backup.statusCode).toBe(200)
    const backupSession = await app.app.inject({
      method: 'GET',
      url: '/api/v1/devices',
      headers: { cookie: cookieHeaderFrom(backup) },
    })
    expect(backupSession.statusCode).toBe(200)

    // Backup codes are single-use: the same code fails the next time.
    const challenge3 = await app.app.inject({
      method: 'POST',
      url: '/api/auth/sign-in/email',
      payload: { email, password: 'fresh-password-42' },
    })
    const reused = await app.app.inject({
      method: 'POST',
      url: '/api/auth/two-factor/verify-backup-code',
      headers: { cookie: cookieHeaderFrom(challenge3) },
      payload: { code: backupCodes[0] },
    })
    expect(reused.statusCode).toBeGreaterThanOrEqual(400)
  })
})
