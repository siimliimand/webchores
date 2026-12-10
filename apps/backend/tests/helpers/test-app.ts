import { randomBytes } from 'node:crypto'
import { buildApp, type AppHandle } from '../../src/server.js'
import { ConsoleMailer } from '../../src/auth/console-mailer.js'
import { loadEnv, type Env } from '../../src/env.js'
import type { TestDatabase } from './test-db.js'

/**
 * Builds an app wired to a per-file test database with:
 * - a fresh capturing ConsoleMailer (read mailer.sent for verification tokens)
 * - Better Auth's rate limiter off (determinism; the pairing limiter stays on
 *   and is configured via env below)
 * - BASE_URL http://localhost:3000 (matches app.inject requests)
 */

export interface TestApp extends AppHandle {
  mailer: ConsoleMailer
}

export function buildTestEnv(db: TestDatabase, overrides: Partial<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: db.url,
    AUTH_SECRET: `test-secret-${randomBytes(24).toString('hex')}`,
    BASE_URL: 'http://localhost:3000',
    LOG_LEVEL: 'warn',
    ...overrides,
  }
}

export function loadTestEnv(db: TestDatabase, overrides: Partial<Record<string, string>> = {}): Env {
  return loadEnv(buildTestEnv(db, overrides))
}

export async function createTestApp(
  db: TestDatabase,
  overrides: Partial<Record<string, string>> = {},
  loggerStream?: NodeJS.WritableStream,
): Promise<TestApp> {
  const mailer = new ConsoleMailer()
  const handle = await buildApp({
    envSource: buildTestEnv(db, overrides),
    mailer,
    authRateLimit: false,
    ...(loggerStream !== undefined ? { loggerStream } : {}),
  })
  return handle as TestApp
}

/** Collects Set-Cookie headers into one Cookie header value for inject(). */
export function cookieHeaderFrom(response: { headers: Record<string, unknown> }): string {
  const raw = response.headers['set-cookie']
  const list = Array.isArray(raw) ? raw : raw ? [raw] : []
  return list
    .map((cookie) => cookie.split(';', 1)[0] ?? '')
    .filter(Boolean)
    .join('; ')
}

export const withBearer = (token: string) => ({ authorization: `Bearer ${token}` })
