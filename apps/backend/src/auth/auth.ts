import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { twoFactor } from 'better-auth/plugins'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Env } from '../env.js'
import * as schema from '../db/schema.js'
import type { Mailer } from './mailer.js'

export type Auth = ReturnType<typeof createAuth>
export type SessionUser = NonNullable<Awaited<ReturnType<Auth['api']['getSession']>>>['user']

/**
 * The INTERNAL header the Fastify auth route uses to hand Better Auth the
 * server-resolved client IP (change harden-for-public-launch, task 3.3,
 * design decision 5): Better Auth never sees Fastify's Request, so
 * `request.ip` — which already honours TRUST_PROXY — rides this header,
 * and `advanced.ipAddress.ipAddressHeaders` below makes Better Auth read
 * EXACTLY it (the server drops any client-supplied copy first, so the
 * value is always its own resolution). The auth limits and the pairing
 * limits therefore key on the same real client address behind the proxy.
 */
export const AUTH_IP_HEADER = 'x-bwa-client-ip'

/**
 * The pinned per-path rate limits (task 3.3): better-auth's limits key on
 * the client IP (see AUTH_IP_HEADER) and storage is the in-memory
 * per-process store (better-auth's default — one process serves auth, so
 * the store survives across requests in production; a restart resets the
 * counters, which is the accepted trade for this deployment size).
 *
 * better-auth's built-in defaults exist (sign-in 10 s / 3, reset + resend
 * 60 s / 3, 2FA 10 s / 3 from the twoFactor plugin); the explicit rules
 * pin OUR numbers so the review document can cite them:
 * - sign-in: 5 attempts per 60 s per client;
 * - password reset (both request paths): 3 per 15 min per client — email
 *   bombing a victim's inbox through us is what this bounds;
 * - verification-email resend: 3 per 15 min per client;
 * - two-factor verification: 10 attempts per 5 min per client — clock
 *   skew and typing deserve retries, guessing does not.
 */
export interface AuthRateLimitRules {
  [path: string]: { window: number; max: number }
}

export const AUTH_RATE_LIMIT_RULES: AuthRateLimitRules = {
  '/sign-in/email': { window: 60, max: 5 },
  '/forget-password': { window: 900, max: 3 },
  '/request-password-reset': { window: 900, max: 3 },
  '/send-verification-email': { window: 900, max: 3 },
  '/two-factor/*': { window: 300, max: 10 },
}

export interface CreateAuthOptions {
  db: NodePgDatabase<typeof schema>
  mailer: Mailer
  env: Pick<Env, 'AUTH_SECRET' | 'BASE_URL' | 'WEB_ORIGIN'>
  /** Better Auth's own IP rate limiter. Tests pass false for determinism. */
  rateLimit?: boolean
  /**
   * Test override for the pinned per-path limits (rate-limit tests need
   * small windows). Production uses AUTH_RATE_LIMIT_RULES unchanged.
   */
  rateLimitRules?: AuthRateLimitRules
}

/**
 * Better Auth instance (decision 14): email + password with required email
 * verification, password reset, optional TOTP two-factor with backup codes,
 * Drizzle adapter on the pg provider. Mounted into Fastify in src/server.ts.
 *
 * Emails go through the Mailer interface — the console mailer today, Postmark
 * in task 9.8. No auth logic outside this module.
 */
export function createAuth({ db, mailer, env, rateLimit = true, rateLimitRules }: CreateAuthOptions) {
  return betterAuth({
    appName: 'Browser Workflow Automation',
    secret: env.AUTH_SECRET,
    baseURL: env.BASE_URL,
    trustedOrigins: env.WEB_ORIGIN ? [env.WEB_ORIGIN] : undefined,
    database: drizzleAdapter(db, {
      provider: 'pg',
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        twoFactor: schema.twoFactor,
      },
    }),
    emailAndPassword: {
      enabled: true,
      // Users must click the verification link before any sign-in succeeds.
      requireEmailVerification: true,
      // Losing the password should lock out every remembered browser.
      revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url, token }) => {
        await mailer.send({
          to: user.email,
          kind: 'password-reset',
          subject: 'Reset your Browser Workflow Automation password',
          text: `Hello ${user.name},\n\nReset your password: ${url}\n\nThe link works for one hour. Token: ${token}`,
        })
      },
    },
    emailVerification: {
      sendVerificationEmail: async ({ user, url, token }) => {
        await mailer.send({
          to: user.email,
          kind: 'email-verification',
          subject: 'Verify your Browser Workflow Automation email',
          text: `Hello ${user.name},\n\nConfirm your email address: ${url}\n\nToken: ${token}`,
        })
      },
    },
    plugins: [
      twoFactor({
        issuer: 'Browser Workflow Automation',
      }),
    ],
    advanced: {
      ipAddress: {
        // The auth limiter keys on the SERVER-resolved client IP handed
        // over by the Fastify auth route (AUTH_IP_HEADER — see its doc and
        // server.ts's injection point), never on a client-supplied header.
        ipAddressHeaders: [AUTH_IP_HEADER],
      },
    },
    rateLimit: {
      enabled: rateLimit,
      // customRules run LAST in better-auth's rule resolution and override
      // the built-in defaults (verified against better-auth 1.7.28).
      customRules: rateLimitRules ?? AUTH_RATE_LIMIT_RULES,
    },
  })
}
