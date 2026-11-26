import Fastify, { type FastifyError, type FastifyInstance } from 'fastify'
import { fromNodeHeaders } from 'better-auth/node'
import { getEnv, loadEnv, type Env } from './env.js'
import { createAuth, type Auth } from './auth/auth.js'
import { ConsoleMailer } from './auth/console-mailer.js'
import type { Mailer } from './auth/mailer.js'
import { createDb, createPool } from './db/client.js'
import { startJobs, type JobsHandle } from './boss.js'
import { createFailureRateLimiter } from './rate-limit.js'
import { HttpError } from './routes/helpers.js'
import { registerHealthRoutes } from './routes/health.js'
import { registerDeviceRoutes } from './routes/devices.js'
import { registerIngestRoutes } from './routes/ingest.js'
import { registerSyncRoutes } from './routes/sync.js'

export interface BuildAppOptions {
  /** Full env source; omit to use the process env (cached) for the server. */
  envSource?: NodeJS.ProcessEnv
  /** Override the mailer (tests inject a capturing ConsoleMailer). */
  mailer?: Mailer
  /** Better Auth rate limiter; tests pass false for determinism. */
  authRateLimit?: boolean
  /** Start pg-boss; defaults to env.JOBS_ENABLED. */
  jobs?: boolean
}

export interface AppHandle {
  app: FastifyInstance
  env: Env
  auth: Auth
  mailer: Mailer
  jobs: JobsHandle | null
  /** Closes the HTTP server, pg-boss and the Postgres pool. */
  close(): Promise<void>
}

/**
 * Builds the Fastify app. No listen() here — src/main.ts runs the server,
 * tests build the app and use app.inject(). This is also where the web-app
 * wave (9.10) hooks in: Better Auth is mounted under /api/auth/*, the
 * /api/v1 contract routes are session- or device-guarded.
 */
export async function buildApp(options: BuildAppOptions = {}): Promise<AppHandle> {
  const env = options.envSource ? loadEnv(options.envSource) : getEnv()

  const app = Fastify({ logger: { level: env.LOG_LEVEL } })
  const pool = createPool(env.DATABASE_URL)
  const db = createDb(pool)
  const mailer = options.mailer ?? new ConsoleMailer()
  const auth = createAuth({
    db,
    mailer,
    env,
    rateLimit: options.authRateLimit ?? true,
  })

  // pg-boss behind env (JOBS_ENABLED=1): queues exist so later waves can send
  // immediately; no workers are registered in this scaffold.
  const jobsEnabled = options.jobs ?? env.JOBS_ENABLED
  const jobs = jobsEnabled ? await startJobs(env.DATABASE_URL, (err) => app.log.error(err)) : null

  // --- Better Auth (sessions, sign-up/sign-in, TOTP, reset) under /api/auth/*
  app.route({
    method: ['GET', 'POST'],
    url: '/api/auth/*',
    async handler(request, reply) {
      const url = new URL(request.url, `http://${request.headers.host}`)
      const headers = fromNodeHeaders(request.headers)
      const req = new Request(url.toString(), {
        method: request.method,
        headers,
        ...(request.body ? { body: JSON.stringify(request.body) } : {}),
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
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ error: 'not-found' })
  })

  // --- /api/v1 contract routes
  registerHealthRoutes(app)
  const pairingLimiter = createFailureRateLimiter({
    maxFailures: env.PAIRING_MAX_FAILURES,
    windowMs: env.PAIRING_FAILURE_WINDOW_MS,
  })
  registerDeviceRoutes(app, { db, auth, authSecret: env.AUTH_SECRET, pairingLimiter })
  registerIngestRoutes(app, { db })
  registerSyncRoutes(app, { db })

  return {
    app,
    env,
    auth,
    mailer,
    jobs,
    async close() {
      await app.close()
      if (jobs) await jobs.close()
      await pool.end()
    },
  }
}
