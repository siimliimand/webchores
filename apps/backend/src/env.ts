import { z } from 'zod'

/**
 * Backend environment. Parsed with zod once at startup (or per buildApp call in
 * tests) so a misconfigured deployment fails fast with a readable message.
 *
 * Nothing here is vendor-specific: DATABASE_URL is a plain Postgres connection
 * string (Ubicloud on Hetzner in production, docker-compose in development).
 */

export const envSchema = z.object({
  /** Standard Postgres connection string. The only DB configuration there is. */
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  /** Better Auth secret (>= 32 chars). Generate with `openssl rand -base64 32`. */
  AUTH_SECRET: z.string().min(32, 'AUTH_SECRET must be at least 32 characters'),
  /** Public base URL of this API; Better Auth builds email links from it. */
  BASE_URL: z.string().url().default('http://localhost:3000'),
  /** Listen port. */
  PORT: z.coerce.number().int().positive().default(3000),
  /** Mailer implementation. 'console' logs emails (dev/test); 'postmark' arrives in task 9.8 behind the same Mailer interface. */
  MAILER: z.enum(['console', 'postmark']).default('console'),
  /** Origin of the web app (same VM in production); added to Better Auth trusted origins. */
  WEB_ORIGIN: z.string().url().optional(),
  /** Start pg-boss and create the job queues (dev/test bootstrap; deploy wave 9.12 owns production). */
  JOBS_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  /** Fastify/pino log level. */
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** Pairing rate limit: consecutive bad codes allowed per IP within the window. */
  PAIRING_MAX_FAILURES: z.coerce.number().int().positive().default(5),
  /** Pairing rate limit window in milliseconds. */
  PAIRING_FAILURE_WINDOW_MS: z.coerce.number().int().positive().default(600_000),
})

export type Env = z.infer<typeof envSchema>

/** Parse an arbitrary env source (defaults to process.env). Pure, no caching. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source)
}

let cached: Env | null = null

/** Lazily parsed + cached env for the running server process (main.ts). */
export function getEnv(): Env {
  cached ??= loadEnv()
  return cached
}

/** Test-only: drop the cache so a later getEnv() re-reads process.env. */
export function resetEnvCacheForTests(): void {
  cached = null
}

const databaseUrlSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
})

/**
 * Narrow parse for tools that only need the database (db:migrate, tests):
 * no AUTH_SECRET etc. required for a pure migration run.
 */
export function loadDatabaseUrl(source: NodeJS.ProcessEnv = process.env): string {
  return databaseUrlSchema.parse(source).DATABASE_URL
}
