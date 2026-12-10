import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import { fromNodeHeaders } from 'better-auth/node'
import { getEnv, loadEnv, type Env } from './env.js'
import { createAuth, type Auth } from './auth/auth.js'
import { ConsoleMailer } from './auth/console-mailer.js'
import { PostmarkMailer } from './auth/postmark-mailer.js'
import type { Mailer } from './auth/mailer.js'
import { createDb, createPool } from './db/client.js'
import { startJobs, startWorkers, type JobsHandle, type WorkersHandle } from './boss.js'
import { createFailureRateLimiter } from './rate-limit.js'
import { HttpError } from './routes/helpers.js'
import { registerHealthRoutes } from './routes/health.js'
import { registerDeviceRoutes } from './routes/devices.js'
import { registerIngestRoutes } from './routes/ingest.js'
import { registerAttachmentRoutes } from './routes/attachments.js'
import { registerSyncRoutes } from './routes/sync.js'
import { registerSettingsRoutes } from './routes/settings.js'
import { registerWorkflowRoutes } from './routes/workflows.js'
import { registerRunRoutes } from './routes/runs.js'
import { registerAccountRoutes } from './routes/account.js'
import { registerBillingRoutes } from './routes/billing.js'
import { registerDraftingRoutes } from './routes/drafting.js'
import { registerConnectorRoutes } from './connector/settings.js'
import { registerConnectorDeviceRoutes } from './connector/device.js'
import { buildAiRouteConfig, type AiRouteConfig } from './ai/config.js'
import { redactedRequestSerializer } from './logging/redact.js'
import { createPaddleProvider, cancelAtProvider, type BillingProvider } from './billing/index.js'
import { registerStaticSpa, type StaticSpaHandle } from './static-spa.js'
import { registerSecurityHeaders } from './security-headers.js'
import { AUTH_IP_HEADER, type AuthRateLimitRules } from './auth/auth.js'
import { LogAlerts, type Alerts } from './jobs/alerts.js'
import { WebhookAlerts } from './jobs/alerts-webhook.js'
import { EmailAlerts } from './jobs/alerts-email.js'

export interface BuildAppOptions {
  /** Full env source; omit to use the process env (cached) for the server. */
  envSource?: NodeJS.ProcessEnv
  /** Override the mailer (tests inject a capturing ConsoleMailer). */
  mailer?: Mailer
  /** Better Auth rate limiter; tests pass false for determinism. */
  authRateLimit?: boolean
  /** Better Auth rate-limit rule override (tests inject small windows). */
  authRateLimitRules?: AuthRateLimitRules
  /** Start pg-boss; defaults to env.JOBS_ENABLED. */
  jobs?: boolean
  /** Override the billing provider (tests stub checkout/portal/webhook verification). */
  billingProvider?: BillingProvider
  /**
   * Override the hosted-AI route configuration (add-hosted-ai-drafting
   * tests inject a ScriptedAiVendor config, or null to force the route
   * off). Default: built from env (null when AI_VENDOR is unset — the
   * route off).
   */
  aiRoute?: AiRouteConfig | null
  /**
   * Pino destination stream override (the redaction test captures log
   * lines here). Default: stdout.
   */
  loggerStream?: NodeJS.WritableStream
}

export interface AppHandle {
  app: FastifyInstance
  env: Env
  auth: Auth
  mailer: Mailer
  jobs: JobsHandle | null
  /** Registered pg-boss workers (only when jobs are on). */
  workers: WorkersHandle | null
  /** The alert channel shared by the workers AND the heartbeat route (tests read LogAlerts.sent). */
  alerts: Alerts
  /** Static SPA serving state (task 9.12) — registered only when the dist dir exists. */
  staticSpa: StaticSpaHandle
  /** Closes the HTTP server, pg-boss and the Postgres pool. */
  close(): Promise<void>
}

/**
 * Picks the Mailer implementation (task 9.8): MAILER=postmark → Postmark
 * REST (requires POSTMARK_TOKEN + POSTMARK_FROM, enforced by env parsing);
 * anything else → the stdout/capturing console mailer for dev and tests.
 */
function resolveMailer(env: Env): Mailer {
  if (env.MAILER === 'postmark') {
    // env parsing (envSchema.superRefine) guarantees both fields here; the
    // explicit guards keep this honest even against a hand-built Env.
    if (!env.POSTMARK_TOKEN || !env.POSTMARK_FROM) {
      throw new Error('MAILER=postmark requires POSTMARK_TOKEN and POSTMARK_FROM')
    }
    return new PostmarkMailer({ serverToken: env.POSTMARK_TOKEN, from: env.POSTMARK_FROM })
  }
  return new ConsoleMailer()
}

/**
 * Builds the Fastify app. No listen() here — src/main.ts runs the server,
 * tests build the app and use app.inject(). This is also where the web-app
 * wave (9.10) hooks in: Better Auth is mounted under /api/auth/*, the
 * /api/v1 contract routes are session- or device-guarded.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<AppHandle> {
  const env = options.envSource ? loadEnv(options.envSource) : getEnv()

  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      // Request-log redaction (add-hosted-ai-drafting task 2.4): bodies and
      // headers are NEVER serialized — the allowlist is in
      // src/logging/redact.ts, pinned by the marker-string test.
      serializers: { req: redactedRequestSerializer },
      ...(options.loggerStream !== undefined ? { stream: options.loggerStream } : {}),
    },
    trustProxy: env.TRUST_PROXY,
  })
  // Form-encoded bodies for the chat connector's OAuth endpoints
  // (add-chat-connector task 2.2): the provider's /oauth2/token and
  // /oauth2/revoke take application/x-www-form-urlencoded (RFC 6749 §4.1.3)
  // and arrive through the /api/auth/* mount below, whose JSON-only default
  // would 415 them. Parsed as the raw string — the better-auth router reads
  // the form body itself.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    done(null, body)
  })
  // When a trusted-proxy list is configured, say so once at startup: the
  // pairing/uninstall rate limiters key on request.ip, which now comes from
  // X-Forwarded-For — that change of identity is worth a log line.
  if (env.TRUST_PROXY !== undefined) {
    app.log.info({ trustProxy: env.TRUST_PROXY }, `trusting X-Forwarded-For from: ${env.TRUST_PROXY.join(', ')}`)
  }
  const pool = createPool(env.DATABASE_URL)
  const db = createDb(pool)
  const mailer = options.mailer ?? resolveMailer(env)
  const auth = createAuth({
    db,
    mailer,
    env,
    rateLimit: options.authRateLimit ?? true,
    ...(options.authRateLimitRules !== undefined ? { rateLimitRules: options.authRateLimitRules } : {}),
  })

  // Static SPA serving (task 9.12, design 15): only when the dist directory
  // exists (dev without a built web app boots API-only). Registered BEFORE
  // the not-found handler is shaped below, so the SPA fallback can serve
  // dist/index.html through reply.sendFile.
  const staticSpa = registerStaticSpa(app, { webDist: env.WEB_DIST })

  // Security headers (harden-for-public-launch tasks 3.1/3.2): EVERY
  // response — SPA and API — gets the app's own CSP, HSTS, no-referrer,
  // nosniff and frame denial, independent of the proxy. Report-only mode
  // (CSP_REPORT_ONLY) is the one-deploy rollout that reads production
  // violations from the logs (/api/v1/csp-report) before enforcement.
  registerSecurityHeaders(app, {
    reportOnly: env.CSP_REPORT_ONLY,
    webDist: staticSpa.root,
    paymentScriptOrigin: env.PAYMENT_SCRIPT_ORIGIN,
  })

  // pg-boss behind env (JOBS_ENABLED=1): queues exist so later waves can send
  // immediately; when jobs are on, this wave's workers register too. The
  // Alerts channel: the webhook when ALERTS_WEBHOOK_URL is set (task 9.12),
  // else the rate-limited ops mailbox when ALERTS_EMAIL is set
  // (jobs/alerts-email.ts — one email per alert kind per 15 minutes), else
  // the stderr LogAlerts default. The webhook wins when both are set — it is
  // the richer channel; email is the rate-limited fallback channel. ONE
  // instance shared by the workers and the heartbeat route, so discrepancies
  // surface uniformly.
  const jobsEnabled = options.jobs ?? env.JOBS_ENABLED
  const jobs = jobsEnabled ? await startJobs(env.DATABASE_URL, (err) => app.log.error(err)) : null
  const alerts: Alerts = env.ALERTS_WEBHOOK_URL
    ? new WebhookAlerts({ url: env.ALERTS_WEBHOOK_URL, onError: (error) => app.log.warn({ err: error }, 'alerts webhook delivery failed') })
    : env.ALERTS_EMAIL
      ? new EmailAlerts({ mailer, to: env.ALERTS_EMAIL, onError: (error) => app.log.warn({ err: error }, 'alerts email delivery failed') })
      : new LogAlerts()
  const alertsChannel = env.ALERTS_WEBHOOK_URL ? 'webhook' : env.ALERTS_EMAIL ? 'email' : 'stderr'
  app.log.info({ alerts: alertsChannel }, `alerts channel: ${alertsChannel}`)
  const workers = jobs
    ? await startWorkers(jobs.boss, {
        db,
        mailer,
        env,
        alerts,
        log: (line) => app.log.info(line),
      })
    : null

  // --- Better Auth (sessions, sign-up/sign-in, TOTP, reset) under /api/auth/*
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    async handler(request, reply) {
      const url = new URL(request.url, `http://${request.headers.host}`)
      // The rate-limit IP source (harden-for-public-launch task 3.3,
      // design decision 5): Better Auth never sees Fastify's Request, so
      // the resolved client address rides this INTERNAL header —
      // Fastify's `request.ip`, which already honours TRUST_PROXY — and
      // Better Auth is configured (advanced.ipAddress.ipAddressHeaders)
      // to read exactly this header. Any client-supplied copy is dropped
      // first: the value below is always the SERVER's resolution, so the
      // auth limits and the pairing limits key on the same real client.
      const headers = fromNodeHeaders(request.headers)
      headers.delete(AUTH_IP_HEADER)
      headers.set(AUTH_IP_HEADER, request.ip)
      const req = new Request(url.toString(), {
        method: request.method,
        headers,
        ...(request.body
          ? {
              // Form-encoded OAuth token/revoke bodies arrive as the parsed
              // string (parser above); pass those through verbatim — the
              // provider reads form bodies. Everything else stays JSON.
              body: typeof request.body === 'string' ? request.body : JSON.stringify(request.body),
            }
          : {}),
      })
      const response = await auth.handler(req)
      reply.status(response.status)
      response.headers.forEach((value, key) => reply.header(key, value))
      return reply.send(response.body ? await response.text() : null)
    },
  })

  // --- Error + not-found shaping: every failure is JSON, never a stack trace
  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode ?? 500
    if (statusCode >= 500) {
      request.log.error(error)
    }
    if (error instanceof HttpError) {
      return reply.code(statusCode).send({
        error: error.code,
        ...(error.details !== undefined ? { details: error.details } : {}),
      })
    }
    if (statusCode < 500) {
      // Fastify's own parse/limit errors surface as a plain bad-request.
      return reply.code(statusCode).send({ error: 'bad-request' })
    }
    return reply.code(500).send({ error: 'internal-error' })
  })
  app.setNotFoundHandler((request, reply) => {
    // SPA fallback (task 9.12, design 15): a GET outside the API surface that
    // matched no file serves dist/index.html — the web app's router owns
    // real paths (/devices, /workflows/:id …), so they must not 404 at the
    // HTTP layer. Everything else (API, auth, non-GET, no static serving)
    // keeps the pinned JSON error shape.
    if (staticSpa.shouldFallback(request)) {
      return reply.sendFile('index.html')
    }
    return reply.code(404).send({ error: 'not-found' })
  })

  // --- /api/v1 contract routes
  // Hosted drafting relay (add-hosted-ai-drafting task 2.3): the route-A
  // config comes from env (AI_VENDOR unset → null → the route answers
  // 503 hosted-ai-off and the heartbeat reports hostedAiAvailable: false);
  // tests override the whole config (ScriptedAiVendor).
  const aiRoute = options.aiRoute !== undefined ? options.aiRoute : buildAiRouteConfig(env)
  registerHealthRoutes(app)
  const pairingLimiter = createFailureRateLimiter({
    maxFailures: env.PAIRING_MAX_FAILURES,
    windowMs: env.PAIRING_FAILURE_WINDOW_MS,
  })
  registerDeviceRoutes(app, { db, auth, authSecret: env.AUTH_SECRET, pairingLimiter })
  registerIngestRoutes(app, { db, boss: jobs?.boss ?? null })
  // Run-notice file attachments (add-email-file-attachments, task 2.2).
  registerAttachmentRoutes(app, { db, boss: jobs?.boss ?? null })
  registerSyncRoutes(app, { db, alerts, hostedAiAvailable: aiRoute !== null })
  registerSettingsRoutes(app, { db, auth })
  registerWorkflowRoutes(app, { db, auth })
  // Run flags (add-ratings-and-autonomy, task 5.2): POST /api/v1/runs/:id/flag.
  registerRunRoutes(app, { db, auth })
  registerAccountRoutes(app, {
    db,
    auth,
    authSecret: env.AUTH_SECRET,
    boss: jobs?.boss ?? null,
    // Deletion cancels at the provider BEFORE any data dies (design decision
    // 8) — the same seam the pg-boss worker uses, so the inline dev/test path
    // cannot skip the cancellation.
    cancelAtProvider: (accountId) =>
      cancelAtProvider(
        db,
        accountId,
        createPaddleProvider({ apiKey: env.PADDLE_API_KEY ?? '', webhookSecret: env.PADDLE_WEBHOOK_SECRET ?? '' }),
      ),
  })
  // Billing (add-billing tasks 2.3/2.4): the webhook (signature-verified) and
  // checkout/portal. The provider defaults to Paddle from env — empty strings
  // keep the app bootable before billing is configured (the webhook then
  // rejects everything, checkout answers 503); tests inject a stub.
  registerBillingRoutes(app, {
    db,
    auth,
    provider: options.billingProvider ??
      createPaddleProvider({ apiKey: env.PADDLE_API_KEY ?? '', webhookSecret: env.PADDLE_WEBHOOK_SECRET ?? '' }),
    webOrigin: env.WEB_ORIGIN ?? env.BASE_URL,
    soloPriceId: env.PADDLE_PRICE_ID_SOLO,
    pilotPriceId: env.PADDLE_PRICE_ID_SOLO_PILOT,
    depositDiscountId: env.PADDLE_DEPOSIT_DISCOUNT_ID,
  })
  // Hosted drafting relay (add-hosted-ai-drafting task 2.3): the route-A
  // config is `aiRoute`, built above.
  registerDraftingRoutes(app, { db, alerts, ai: aiRoute })

  // Chat connector (add-chat-connector task 2.2, decision-log 018): the
  // OAuth 2.1 authorization server itself is the @better-auth/mcp plugin
  // wired in src/auth/auth.ts (its /api/auth/oauth2/* endpoints ride the
  // mount above). This registers what the plugin does NOT provide: the
  // root-level RFC 9728/8414 discovery forwarders (Claude probes the
  // origin root, not the auth mount) and the session-authed Settings
  // contract (GET/DELETE /api/v1/connector/apps). The MCP unit's per-request
  // revocation seam lives in src/connector/revocation.ts.
  registerConnectorRoutes(app, { db, auth })
  // The connector's device half (add-chat-connector tasks 2.4/2.5): the
  // upload/pull/ack routes the paired extension calls, wired integrator-side
  // as the two connector units agreed (the MCP unit owns registerConnectorRoutes).
  registerConnectorDeviceRoutes(app, { db })

  return {
    app,
    env,
    auth,
    mailer,
    jobs,
    workers,
    alerts,
    staticSpa,
    async close() {
      await app.close()
      if (workers) await workers.stop()
      if (jobs) await jobs.close()
      await pool.end()
    },
  }
}
