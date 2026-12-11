import { betterAuth } from 'better-auth'
import { drizzleAdapter } from 'better-auth/adapters/drizzle'
import { twoFactor, jwt } from 'better-auth/plugins'
import { mcp } from '@better-auth/mcp'
import type { NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { Env } from '../env.js'
import * as schema from '../db/schema.js'
import { makeConnectorRedirectValidator } from '../connector/redirect-allowlist.js'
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
  env: Pick<Env, 'AUTH_SECRET' | 'BASE_URL' | 'WEB_ORIGIN' | 'CONNECTOR_VENDORS'>
  /** Better Auth's own IP rate limiter. Tests pass false for determinism. */
  rateLimit?: boolean
  /**
   * Test override for the pinned per-path limits (rate-limit tests need
   * small windows). Production uses AUTH_RATE_LIMIT_RULES unchanged.
   */
  rateLimitRules?: AuthRateLimitRules
}

/**
 * The chat connector's scope vocabulary (add-chat-connector task 2.2,
 * decision-log 018). `drafting` is the one scope the MCP tools implement;
 * `offline_access` is the refresh-token mechanism (decision-log 018 fact 4:
 * Claude appends it when the AS metadata lists it — without it Claude would
 * lose access at access-token expiry). It is deliberately NOT in the PRM's
 * scopes_supported (the plugin filters refresh scopes out of resource
 * metadata; they stay authorization-server metadata) and every dynamically
 * registered client's capability set is narrowed to EXACTLY these two via
 * clientRegistrationDefaultScopes — the plugin's default would advertise ALL
 * scopes, which for this server would be these two anyway, but the pin keeps
 * that true by construction even if scopes grow later.
 */
const CONNECTOR_SCOPES = ['drafting', 'offline_access'] as const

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
        // The @better-auth/mcp OAuth-provider tables (add-chat-connector,
        // task 2.1 — decision-log 018). The KEYS are the plugin's model
        // names (load-bearing — the adapter resolves model → table through
        // them); the tables themselves are mapped in schema/auth.ts.
        oauthClient: schema.oauthClient,
        oauthResource: schema.oauthResource,
        oauthClientResource: schema.oauthClientResource,
        oauthRefreshToken: schema.oauthRefreshToken,
        oauthAccessToken: schema.oauthAccessToken,
        oauthConsent: schema.oauthConsent,
        oauthClientAssertion: schema.oauthClientAssertion,
        // The jwt() plugin's signing-key store (its schema-parity check
        // requires the mapping to exist at boot).
        jwks: schema.jwks,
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
      // The chat connector's OAuth 2.1 authorization server (add-chat-connector
      // task 2.2, decision-log 018): @better-auth/mcp over the OAuth provider
      // plugin. Every non-default choice below is a RESEARCHED constraint:
      //
      // - resource: the canonical /mcp URL (RFC 8707). Issued access tokens
      //   are audience-bound to it, it seeds the oauthResource row, and it is
      //   the `resource` in the RFC 9728 metadata Claude discovers. HTTP is
      //   accepted only on loopback, which keeps dev/test honest.
      // - loginPage/consentPage: OUR web app's routes. Unauthenticated
      //   /api/auth/oauth2/authorize navigations redirect here with the FULL
      //   signed authorize query in the URL; the sign-in flow (including its
      //   2FA challenge — better-auth refuses to hand out a session before
      //   the second factor, proven by tests/auth-flow.test.ts) completes and
      //   resumes the authorize. The consent page POSTs
      //   /api/auth/oauth2/consent { accept, oauth_query } and follows the
      //   returned redirect URL (contract restated in the report + tests).
      // - allowDynamicClientRegistration + allowUnauthenticatedClient
      //   Registration: Claude arrives WITHOUT a session (decision-log 018:
      //   DCR supported by default; CIMD deliberately unadvertised so the
      //   documented fallback selects DCR). The plugin rate-limits
      //   /oauth2/register to 5/min/IP (its own rateLimit rules).
      // - scopes + clientRegistrationDefaultScopes: narrowed to drafting +
      //   offline_access. The plugin's default persists ALL server scopes on
      //   every dynamic registration — never acceptable; the default would
      //   be harmless today only because the vocabulary is already two
      //   entries, and this option keeps it true by construction.
      // - clientRegistrationDefaultApplicationType: 'infer' — registrations
      //   that omit application_type become native when any redirect URI is
      //   an http loopback (Claude Code), web otherwise (claude.ai), so the
      //   RFC 8252 port-agnostic loopback matching applies to exactly the
      //   clients that need it without loosening web-client policy.
      // - refreshTokenReuseInterval: 0 — the plugin's MCP default (30 s)
      //   lets a rotated refresh token be replayed inside the window; for a
      //   public client that is precisely the replay revocation is supposed
      //   to catch. Zero keeps strict rotation semantics.
      // - grantTypes: authorization_code + refresh_token ONLY — the
      //   design-decision-2 list; client_credentials (M2M) is removed from
      //   metadata and the token endpoint.
      // - validateRedirectUri: the vendor allowlist
      //   (src/connector/redirect-allowlist.ts — the single place holding
      //   the vendor callbacks), bound to the boot-validated
      //   CONNECTOR_VENDORS list: Claude's callbacks are always on; the
      //   ChatGPT callback authorizes only while its vendor is switched on
      //   (add-chatgpt-connector task 2.1, design decision 2).
      //
      // JWT access tokens (the jwt() plugin below): 1 h TTL, aud-bound to
      // `resource`, carrying sub (account), azp/client_id (client), scope and
      // jti. Because JWTs are self-contained, /oauth2/revoke cannot retract
      // one — revocation is enforced by the DB check in
      // src/connector/revocation.ts, which the MCP unit calls per request.
      mcp({
        loginPage: '/signin',
        consentPage: '/connector/consent',
        resource: `${env.BASE_URL}/mcp`,
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        scopes: [...CONNECTOR_SCOPES],
        clientRegistrationDefaultScopes: [...CONNECTOR_SCOPES],
        clientRegistrationDefaultApplicationType: 'infer',
        refreshTokenReuseInterval: 0,
        grantTypes: ['authorization_code', 'refresh_token'],
        validateRedirectUri: makeConnectorRedirectValidator(env.CONNECTOR_VENDORS),
      }),
      // Session JWTs for the provider's token signing (required by the mcp()
      // plugin for JWT access tokens). disableSettingJwtHeader is the
      // documented pairing for OAuth-provider setups: session payloads are no
      // longer minted into response headers, so the JWKS key signs ONLY
      // connector access tokens (which always carry `azp` + the /mcp
      // audience — requireMcpAuth enforces both, so a session JWT could never
      // pass as an access token). (The docs' `disabledPaths: ['/token']`
      // does not exist in the installed 1.7.30 types; the jwt plugin's own
      // /token endpoint lives at /api/auth/token, disjoint from the provider's
      // /api/auth/oauth2/token.)
      jwt({
        disableSettingJwtHeader: true,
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
