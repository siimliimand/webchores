import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { twoFactor } from 'better-auth/plugins'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Env } from '../env.js'
import * as schema from '../db/schema.js'
import type { Mailer } from './mailer.js'

export type Auth = ReturnType<typeof createAuth>
export type SessionUser = NonNullable<Awaited<ReturnType<Auth['api']['getSession']>>>['user']

export interface CreateAuthOptions {
  db: NodePgDatabase<typeof schema>
  mailer: Mailer
  env: Pick<Env, 'AUTH_SECRET' | 'BASE_URL' | 'WEB_ORIGIN'>
  /** Better Auth's own IP rate limiter. Tests pass false for determinism. */
  rateLimit?: boolean
}

/**
 * Better Auth instance (decision 14): email + password with required email
 * verification, password reset, optional TOTP two-factor with backup codes,
 * Drizzle adapter on the pg provider. Mounted into Fastify in src/server.ts.
 *
 * Emails go through the Mailer interface — the console mailer today, Postmark
 * in task 9.8. No auth logic outside this module.
 */
export function createAuth({ db, mailer, env, rateLimit = true }: CreateAuthOptions) {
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
    rateLimit: { enabled: rateLimit },
  })
}
