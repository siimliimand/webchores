import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { expect } from 'vitest'
import { devices, user } from '../../src/db/schema.js'
import { cookieHeaderFrom, type TestApp } from './test-app.js'
import type { TestDatabase } from './test-db.js'

/**
 * Shared fixtures for the sync/ingest/read-route test files: a verified
 * account (via the real sign-up → verify → sign-in surface) and paired
 * devices (via the real pairing-code → pair surface).
 */

export interface Account {
  email: string
  sessionCookie: string
  userId: string
}

export async function createVerifiedAccount(app: TestApp, db: TestDatabase, email: string): Promise<Account> {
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

export async function pairDevice(app: TestApp, account: Account): Promise<{ token: string; deviceId: string }> {
  const issued = await app.app.inject({
    method: 'POST',
    url: '/api/v1/devices/pairing-code',
    headers: { cookie: account.sessionCookie },
  })
  expect(issued.statusCode).toBe(200)
  const { code } = issued.json() as { code: string }
  const pair = await app.app.inject({
    method: 'POST',
    url: '/api/v1/devices/pair',
    payload: { code },
  })
  expect(pair.statusCode).toBe(200)
  const body = pair.json() as { deviceToken: string; deviceId: string }
  return { token: body.deviceToken, deviceId: body.deviceId }
}

/** Inserts a bare user row (unit tests that never go through Better Auth). */
export async function insertBareUser(db: TestDatabase, email: string): Promise<string> {
  const id = randomUUID()
  await db.db.insert(user).values({ id, name: email.split('@')[0] ?? 'user', email, emailVerified: true })
  return id
}

/** Inserts a device row for direct-seeded unit tests (hash is opaque here). */
export async function insertBareDevice(db: TestDatabase, accountId: string): Promise<string> {
  const id = randomUUID()
  await db.db.insert(devices).values({ id, accountId, name: 'Browser extension', tokenHash: randomUUID() })
  return id
}

// ---------------------------------------------------------------------------
// Ingest entry factories (run-result + sign-in-email)
// ---------------------------------------------------------------------------

export interface StepLogFactoryInput {
  stepId?: string
  type?: string
  status?: string
  startedAt?: string
  finishedAt?: string | null
  locatorMatched?: string | null
  /** add-repair-flow (task 1.1): the matched element's semantic identity, nullable. */
  matchedRole?: string | null
  matchedName?: string | null
  /** add-repair-flow (task 1.2): the free-string step outcome ('nothing-found' | 'page-changed'). */
  outcome?: string
  /** add-soak-evidence-report (task 1.1): the download's structured capture method. */
  captureMethod?: 'fetch' | 'blob-catch' | 'watch'
  checks?: Array<{ name: string; passed: boolean; expected?: string }>
  /** Doc-derived warnings (fallback locators, retries) — never page content. */
  warnings?: string[]
  error?: string
}

export function stepLog(input: StepLogFactoryInput = {}): {
  stepId: string
  type: string
  status: string
  startedAt: string
  finishedAt: string | null
  locatorMatched: string | null
  matchedRole?: string | null
  matchedName?: string | null
  outcome?: string
  captureMethod?: 'fetch' | 'blob-catch' | 'watch'
  checks: Array<{ name: string; passed: boolean; expected?: string }>
  warnings?: string[]
  error?: string
} {
  return {
    stepId: input.stepId ?? 's1',
    type: input.type ?? 'navigate',
    status: input.status ?? 'succeeded',
    startedAt: input.startedAt ?? '2026-11-26T09:00:00.000Z',
    finishedAt: input.finishedAt === undefined ? '2026-11-26T09:00:02.000Z' : input.finishedAt,
    locatorMatched: input.locatorMatched ?? null,
    ...(input.matchedRole !== undefined ? { matchedRole: input.matchedRole } : {}),
    ...(input.matchedName !== undefined ? { matchedName: input.matchedName } : {}),
    ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
    ...(input.captureMethod !== undefined ? { captureMethod: input.captureMethod } : {}),
    checks: input.checks ?? [{ name: 'expected-page', passed: true, expected: 'Statements' }],
    ...(input.warnings !== undefined ? { warnings: input.warnings } : {}),
    ...(input.error !== undefined ? { error: input.error } : {}),
  }
}

export interface RunResultFactoryInput {
  id?: string
  runId?: string
  workflowClientId?: string
  workflowName?: string
  status?:
    | 'succeeded'
    | 'failed-and-notified'
    | 'expired-missed'
    | 'skipped-duplicate'
    | 'skipped-superseded'
    | 'stopped-by-user'
    | 'sign-in-requested'
    | 'ask-human'
  /** Only with status 'skipped-superseded' (pinned wire contract). */
  supersededBy?: { id: string; dueTimeIso: string }
  startedAt?: string
  finishedAt?: string | null
  scheduledDueTime?: string | null
  triggerKind?: 'schedule' | 'on-demand'
  noticeWanted?: boolean
  /** add-soak-evidence-report (task 1.1): only with a waiting status. */
  waitingOrigin?: string
  log?: ReturnType<typeof stepLog>[]
}

export function runResultEntry(input: RunResultFactoryInput = {}) {
  return {
    id: input.id ?? 'outbox-1',
    kind: 'run-result' as const,
    runId: input.runId ?? 'run-1',
    workflowClientId: input.workflowClientId ?? 'wf-1',
    workflowName: input.workflowName ?? 'Monthly statements',
    status: input.status ?? ('succeeded' as const),
    ...(input.supersededBy !== undefined ? { supersededBy: input.supersededBy } : {}),
    startedAt: input.startedAt ?? '2026-11-26T09:00:00.000Z',
    finishedAt: input.finishedAt === undefined ? '2026-11-26T09:01:30.000Z' : input.finishedAt,
    scheduledDueTime: input.scheduledDueTime === undefined ? '2026-12-01T08:00:00.000Z' : input.scheduledDueTime,
    triggerKind: input.triggerKind ?? ('schedule' as const),
    noticeWanted: input.noticeWanted ?? false,
    ...(input.waitingOrigin !== undefined ? { waitingOrigin: input.waitingOrigin } : {}),
    log: input.log ?? [stepLog()],
  }
}

export interface SignInEmailFactoryInput {
  id?: string
  sites?: string[]
  reason?: 'run' | 'early-check'
  raisedAt?: string
  extId?: string
}

export function signInEmailEntry(input: SignInEmailFactoryInput = {}) {
  return {
    id: input.id ?? 'outbox-si-1',
    kind: 'sign-in-email' as const,
    payload: {
      sites: input.sites ?? ['https://bank.example'],
      reason: input.reason ?? ('run' as const),
      raisedAt: input.raisedAt ?? '2026-11-26T09:00:10.000Z',
      ...(input.extId !== undefined ? { extId: input.extId } : {}),
    },
  }
}

/** A minimal valid workflow document shape (stored verbatim by backup). */
export function workflowDoc(clientId: string, version: number, name = 'Monthly statements'): Record<string, unknown> {
  return {
    id: clientId,
    schema: '1.0',
    version,
    name,
    kind: 'fetch',
    permissions: { domains: ['example.com'], writes: false },
    inputs: {},
    steps: [{ id: 's1', type: 'navigate', url: 'https://example.com' }],
  }
}
