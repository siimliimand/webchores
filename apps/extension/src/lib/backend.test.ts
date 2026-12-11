/**
 * Unit tests for the typed backend client (task 8.3) over a FAKE fetch:
 * the success paths, every honest failure (401/429/5xx/network/malformed),
 * and the stored→wire mapping — the exact field names the backend wave
 * must match. Pure Node, no stores runtime.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import {
  BackendError,
  ACCOUNT_DELETED_NOTICE,
  backendErrorText,
  createBackendClient,
  isAccountDeletedError,
  isPlanRequiredError,
  isUnauthorizedError,
  resolveScheduleOwner,
  retryableFailureReason,
  toIngestEntry,
  toRunResultWireEntry,
  type FetchLike,
  type IngestEntry,
  type RunResultWireEntry,
  type SyncBackupWirePayload,
} from './backend'
import { DEFAULT_BACKEND_URL } from './config'
import type { OutboxEntry, RunResultOutboxEntry } from './stores'

/* ------------------------------------------------------------------ */
/* Fake fetch                                                           */
/* ------------------------------------------------------------------ */

class FakeFetch {
  readonly calls: Array<{ url: string; init?: RequestInit }> = []

  constructor(private readonly handler: (call: { url: string; init?: RequestInit }) => Response | Promise<Response>) {}

  readonly fetch: FetchLike = async (url, init) => {
    const call = { url, init }
    this.calls.push(call)
    return this.handler(call)
  }

  get last(): { url: string; init?: RequestInit } | undefined {
    return this.calls[this.calls.length - 1]
  }
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

function makeWireEntry(id: string): IngestEntry {
  return {
    id,
    runId: 'run-1',
    workflowClientId: 'wf_monthly',
    workflowName: 'Download monthly statement',
    status: 'succeeded',
    startedAt: '2026-11-25T08:00:01.000Z',
    finishedAt: '2026-11-25T08:00:05.000Z',
    scheduledDueTime: '2026-11-25T08:00:00.000Z',
    triggerKind: 'schedule',
    noticeWanted: true,
    log: [
      {
        stepId: 's1',
        type: 'navigate',
        status: 'passed',
        startedAt: '2026-11-25T08:00:01.000Z',
        finishedAt: '2026-11-25T08:00:02.000Z',
        locatorMatched: null,
        checks: [],
      },
    ],
  }
}

function makeStoredRunResult(overrides: Partial<RunResultOutboxEntry> = {}): RunResultOutboxEntry {
  return {
    id: 'entry-1',
    runId: 'run-1',
    workflowId: 'wf_monthly',
    occurrenceId: 'wf_monthly@2026-11-25T08:00:00.000Z',
    summary: { status: 'succeeded', endedAt: '2026-11-25T08:00:05.000Z' },
    attempts: 0,
    queuedAt: '2026-11-25T08:00:05.000Z',
    workflowName: 'Download monthly statement',
    startedAt: '2026-11-25T08:00:01.000Z',
    finishedAt: '2026-11-25T08:00:05.000Z',
    scheduledDueTime: '2026-11-25T08:00:00.000Z',
    triggerKind: 'scheduled',
    noticeWanted: true,
    log: [
      {
        stepId: 's1',
        type: 'navigate',
        status: 'passed',
        startedAt: '2026-11-25T08:00:01.000Z',
        endedAt: '2026-11-25T08:00:02.000Z',
      },
    ],
    ...overrides,
  }
}

/* ------------------------------------------------------------------ */
/* Client: sync + backup (task 9.13/A1)                                 */
/* ------------------------------------------------------------------ */

describe('registerSchedules / pushBackup / fetchBackup', () => {
  test('registerSchedules POSTs the full-state payload with the bearer token; the reply carries the withdrawn list', async () => {
    const withdrawn = [{ clientId: 'wf_moved', name: 'Monthly report', withdrawnAtIso: '2026-12-09T12:00:00.000Z' }]
    const fake = new FakeFetch(() => jsonResponse(200, { ok: true, withdrawnWorkflows: withdrawn }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const payload = {
      schedules: [
        {
          workflowClientId: 'wf_daily',
          workflowName: 'Daily fetch',
          trigger: {
            type: 'schedule',
            cron: '0 8 * * *',
            timezone: 'UTC',
            lateRunDays: 2,
          } as const,
          workflowVersion: 1,
        },
      ],
      withdrawn: [],
    }

    const result = await client.registerSchedules(payload)

    expect(result).toEqual({ ok: true, withdrawnWorkflows: withdrawn })
    expect(fake.last?.url).toBe('https://backend.test/api/v1/sync/schedules')
    expect(fake.last?.init?.method).toBe('POST')
    expect((fake.last?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual(payload)
  })

  test('fetchBackup returns the restore payload with the schedule-owner sibling map', async () => {
    const fake = new FakeFetch(() =>
      jsonResponse(200, {
        workflows: [
          {
            clientId: 'wf_daily',
            name: 'Daily',
            activeVersion: 1,
            versions: {},
            approvals: {},
            testCases: [],
          },
        ],
        scheduleOwnerByWorkflow: { wf_daily: { deviceId: 'dev-1', deviceName: 'Laptop A' } },
      }),
    )
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const result = await client.fetchBackup()
    expect(result.workflows).toHaveLength(1)
    expect(result.scheduleOwnerByWorkflow).toEqual({
      wf_daily: { deviceId: 'dev-1', deviceName: 'Laptop A' },
    })
  })

  test('pushBackup POSTs the account-level payload with the bearer token', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { ok: true }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const payload: SyncBackupWirePayload = {
      workflows: [
        {
          clientId: 'wf_1',
          name: 'Fetch',
          versions: { '1': { id: 'wf_1' } },
          activeVersion: 1,
          approvals: { '1': { approvedAt: '2026-01-01T00:00:00.000Z' } },
          testCases: [],
        },
      ],
    }

    const result = await client.pushBackup(payload)

    expect(result).toEqual({ ok: true })
    expect(fake.last?.url).toBe('https://backend.test/api/v1/sync/backup')
    expect(fake.last?.init?.method).toBe('POST')
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual(payload)
  })

  test('fetchBackup GETs the restore payload (approvals are metadata; ratings + autonomy ride through, task 5.1)', async () => {
    const wire = {
      workflows: [
        {
          clientId: 'wf_1',
          name: 'Fetch',
          versions: { '1': { id: 'wf_1' } },
          activeVersion: null,
          approvals: { '1': { approvedAt: '2026-01-01T00:00:00.000Z' } },
          testCases: [
            {
              id: 'run-1:failed-run',
              workflowId: 'wf_1',
              runId: 'run-1',
              version: 1,
              createdAt: '2026-01-01T00:00:00.000Z',
              dueTimeIso: null,
              origin: 'failed-run',
              problem: 'it failed',
              inputs: {},
              outcome: { status: 'failed-and-notified' },
              expect: { mustSucceed: true },
              active: true,
            },
          ],
          ratings: [
            {
              runId: 'run-1',
              version: 1,
              verdict: 'needs-fix',
              note: 'wrong column',
              at: '2026-01-02T00:00:00.000Z',
            },
          ],
          autonomy: { level: 3 },
        },
        // A legacy entry carries neither ratings nor autonomy — both absent.
        {
          clientId: 'wf_legacy',
          name: 'Legacy',
          versions: {},
          activeVersion: null,
          approvals: {},
          testCases: [],
        },
      ],
    }
    const fake = new FakeFetch(() => jsonResponse(200, wire))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })

    const result = await client.fetchBackup()

    expect(result).toEqual(wire)
    expect(result.workflows[0]?.ratings).toHaveLength(1)
    expect(result.workflows[0]?.autonomy).toEqual({ level: 3 })
    expect(result.workflows[1]?.ratings).toBeUndefined()
    expect(result.workflows[1]?.autonomy).toBeUndefined()
    expect(fake.last?.url).toBe('https://backend.test/api/v1/sync/backup')
    expect(fake.last?.init?.method).toBe('GET')
    expect((fake.last?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
  })

  test('every sync call refuses without a token and maps failures through the typed taxonomy', async () => {
    const unpaired = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => null,
      fetch: new FakeFetch(() => jsonResponse(200, { ok: true })).fetch,
    })
    await expect(unpaired.registerSchedules({ schedules: [], withdrawn: [] })).rejects.toThrow(/pair/i)
    await expect(unpaired.pushBackup({ workflows: [] })).rejects.toThrow(/pair/i)
    await expect(unpaired.fetchBackup()).rejects.toThrow(/pair/i)

    const fake = new FakeFetch(() => jsonResponse(503, {}))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const error = await client.registerSchedules({ schedules: [], withdrawn: [] }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BackendError)
    expect((error as BackendError).kind).toBe('server')

    const badReply = new FakeFetch(() => jsonResponse(200, { unexpected: true }))
    const lying = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: badReply.fetch,
    })
    await expect(lying.registerSchedules({ schedules: [], withdrawn: [] })).rejects.toThrow(/ok: true/)
    await expect(lying.pushBackup({ workflows: [] })).rejects.toThrow(/ok: true/)
    await expect(lying.fetchBackup()).rejects.toThrow(/workflows/)
  })
})

/* ------------------------------------------------------------------ */
/* Client: ingest                                                       */
/* ------------------------------------------------------------------ */

describe('ingest', () => {
  let fake: FakeFetch

  beforeEach(() => {
    fake = new FakeFetch(() => jsonResponse(200, { accepted: 2 }))
  })

  test('posts the batch to /api/v1/ingest with the bearer token and returns the accepted count', async () => {
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const entries = [
      makeWireEntry('a'),
      {
        id: 'b',
        kind: 'sign-in-email' as const,
        payload: {
          sites: ['portal.example'],
          reason: 'run' as const,
          raisedAt: '2026-11-25T08:00:00.000Z',
        },
      },
    ]

    const result = await client.ingest(entries)

    expect(result).toEqual({ accepted: 2 })
    expect(fake.last?.url).toBe('https://backend.test/api/v1/ingest')
    expect(fake.last?.init?.method).toBe('POST')
    const headers = fake.last?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer tok-1')
    expect(headers['content-type']).toBe('application/json')
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual({ entries })
  })

  test('never calls the backend without a token', async () => {
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => null,
      fetch: fake.fetch,
    })
    await expect(client.ingest([makeWireEntry('a')])).rejects.toThrow(/pair/i)
    expect(fake.calls).toHaveLength(0)
  })

  test('401 means a revoked token (unauthorized)', async () => {
    fake = new FakeFetch(() => jsonResponse(401, { error: 'token revoked' }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const error = await client.ingest([makeWireEntry('a')]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BackendError)
    expect((error as BackendError).kind).toBe('unauthorized')
    expect((error as BackendError).status).toBe(401)
    expect(backendErrorText(error)).toContain('revoked')
  })

  test('410 with error account-deleted maps to the account-deleted kind (add-account-data-rights)', async () => {
    fake = new FakeFetch(() => jsonResponse(410, { error: 'account-deleted' }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const error = await client.ingest([makeWireEntry('a')]).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BackendError)
    expect((error as BackendError).kind).toBe('account-deleted')
    expect((error as BackendError).status).toBe(410)
    expect(isAccountDeletedError(error)).toBe(true)
    // The pinned one-time panel notice, verbatim.
    expect(backendErrorText(error)).toBe(ACCOUNT_DELETED_NOTICE)
    // A plain unknown token keeps its plain meaning — 410 is ONLY the deleted account.
    expect(isAccountDeletedError(new BackendError('unauthorized', 401, 'nope'))).toBe(false)
  })

  test('402 parses to kind plan-required and carries the body\\u2019s entitlement (add-billing, decision 4)', async () => {
    fake = new FakeFetch(() =>
      jsonResponse(402, {
        error: 'plan-required',
        entitlement: 'backup',
        message: 'backup needs the solo plan',
      }),
    )
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const error = await client.pushBackup({ workflows: [] }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(BackendError)
    expect((error as BackendError).kind).toBe('plan-required')
    expect((error as BackendError).status).toBe(402)
    expect((error as BackendError).entitlement).toBe('backup')
    expect(isPlanRequiredError(error)).toBe(true)
    expect(isPlanRequiredError(error, 'backup')).toBe(true)
    // A different entitlement's answer does not match this one (and an
    // unnamed 402 matches only the bare guard).
    expect(isPlanRequiredError(error, 'watchEmails')).toBe(false)
    // It is NOT an auth failure and NEVER a deletion: the unpair guards
    // (401/410 only) cannot see it — the feature answer keeps the pairing.
    expect(isUnauthorizedError(error)).toBe(false)
    expect(isAccountDeletedError(error)).toBe(false)
    expect(backendErrorText(error)).toContain('not part of the current plan')
  })

  test('a 402 without (or with a non-string) entitlement parses honestly as unnamed', async () => {
    fake = new FakeFetch(() => jsonResponse(402, { error: 'plan-required' }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const error = await client.pushBackup({ workflows: [] }).catch((e: unknown) => e)
    expect((error as BackendError).kind).toBe('plan-required')
    expect((error as BackendError).entitlement).toBeUndefined()
    expect(isPlanRequiredError(error)).toBe(true)
    expect(isPlanRequiredError(error, 'backup')).toBe(false) // unknown feature never matches a named guard
  })

  test('isPlanRequiredError guards reject non-plan errors and named mismatches', () => {
    expect(isPlanRequiredError(new BackendError('unauthorized', 401, 'x'))).toBe(false)
    expect(isPlanRequiredError(new BackendError('account-deleted', 410, 'x'))).toBe(false)
    expect(isPlanRequiredError(new Error('plain'))).toBe(false)
    expect(isPlanRequiredError(new BackendError('plan-required', 402, 'x', 'attachments'), 'backup')).toBe(false)
    expect(isPlanRequiredError(new BackendError('plan-required', 402, 'x', 'attachments'), 'attachments')).toBe(true)
  })

  test('5xx and network errors are retryable failures', async () => {
    const server = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: new FakeFetch(() => jsonResponse(503, {})).fetch,
    })
    const serverError = await server.ingest([]).catch((e: unknown) => e)
    expect((serverError as BackendError).kind).toBe('server')

    const offline = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: new FakeFetch(() => {
        throw new TypeError('fetch failed')
      }).fetch,
    })
    const networkError = await offline.ingest([]).catch((e: unknown) => e)
    expect((networkError as BackendError).kind).toBe('network')
    expect((networkError as BackendError).status).toBeNull()
  })

  test('429 and other 4xx map to rate-limited / bad-request', async () => {
    const limited = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: new FakeFetch(() => jsonResponse(429, { error: 'slow down' })).fetch,
    })
    expect(((await limited.ingest([]).catch((e: unknown) => e)) as BackendError).kind).toBe('rate-limited')

    const bad = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: new FakeFetch(() => jsonResponse(422, {})).fetch,
    })
    expect(((await bad.ingest([]).catch((e: unknown) => e)) as BackendError).kind).toBe('bad-request')
  })

  test('defaults to DEFAULT_BACKEND_URL when no override is set', async () => {
    const client = createBackendClient({ token: async () => 'tok-1', fetch: fake.fetch })
    await client.ingest([])
    expect(fake.last?.url).toBe(`${DEFAULT_BACKEND_URL}/api/v1/ingest`)
  })
})

/* ------------------------------------------------------------------ */
/* Client: pair                                                         */
/* ------------------------------------------------------------------ */

describe('pair', () => {
  test('exchanges the code for the device token WITHOUT an auth header', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { deviceToken: 'tok-9', deviceId: 'dev-42' }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', fetch: fake.fetch })

    const result = await client.pair('ABCD-1234')

    expect(result).toEqual({ deviceToken: 'tok-9', deviceId: 'dev-42' })
    expect(fake.last?.url).toBe('https://backend.test/api/v1/devices/pair')
    expect(fake.last?.init?.method).toBe('POST')
    const headers = fake.last?.init?.headers as Record<string, string>
    expect(headers.authorization).toBeUndefined()
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual({ code: 'ABCD-1234' })
  })

  test('401 invalid/expired/used and 429 rate-limited map honestly', async () => {
    const invalid = createBackendClient({
      backendUrl: 'https://backend.test',
      fetch: new FakeFetch(() => jsonResponse(401, {})).fetch,
    })
    const invalidError = await invalid.pair('XXXX-XXXX').catch((e: unknown) => e)
    expect((invalidError as BackendError).kind).toBe('unauthorized')
    expect(backendErrorText(invalidError)).toContain('invalid, expired, or already used')

    const limited = createBackendClient({
      backendUrl: 'https://backend.test',
      fetch: new FakeFetch(() => jsonResponse(429, {})).fetch,
    })
    const limitedError = await limited.pair('XXXX-XXXX').catch((e: unknown) => e)
    expect((limitedError as BackendError).kind).toBe('rate-limited')
    expect(backendErrorText(limitedError)).toContain('rate-limiting')
  })

  test('a reply without tokens is a server error, not a success', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { nope: true }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', fetch: fake.fetch })
    const error = await client.pair('ABCD-1234').catch((e: unknown) => e)
    expect((error as BackendError).kind).toBe('server')
  })
})

/* ------------------------------------------------------------------ */
/* Client: device heartbeat (task 2.2, design decision 1)               */
/* ------------------------------------------------------------------ */

describe('heartbeat', () => {
  const payload = {
    nextDue: [{ workflowClientId: 'wf_daily', nextDueTime: '2026-11-26T08:00:00.000Z' }],
    missing: [],
  }

  test('POSTs exactly `{ nextDue: [...] }` with the bearer token; the pinned `200 { withdrawnWorkflows }` reply', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [] }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })

    await expect(client.heartbeat(payload)).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: [],
      pendingFlags: [],
    })

    expect(fake.last?.url).toBe('https://backend.test/api/v1/sync/heartbeat')
    expect(fake.last?.init?.method).toBe('POST')
    expect((fake.last?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual(payload)
  })

  test('the request carries acknowledgedFlagIds verbatim when the device has applied flags to ack (task 5.4)', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const withAcks = { ...payload, acknowledgedFlagIds: ['flag-uuid-1', 'flag-uuid-2'] }

    await expect(client.heartbeat(withAcks)).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: [],
      pendingFlags: [],
    })
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual(withAcks)
  })

  test('the reply carries the withdrawn-workflow list verbatim (design decision 8) and pendingFlags verbatim (task 5.4)', async () => {
    const withdrawn = [
      {
        clientId: 'wf_daily',
        name: 'Daily statements',
        withdrawnAtIso: '2026-12-09T12:00:00.000Z',
      },
    ]
    const pendingFlags = [
      {
        id: 'flag-1',
        workflowClientId: 'wf_daily',
        runId: 'run-9',
        reason: 'looked wrong in the web app',
      },
    ]
    const fake = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: withdrawn, pendingFlags }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    await expect(client.heartbeat(payload)).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: withdrawn,
      pendingFlags,
    })
  })

  test('a lagging backend omitting pendingFlags reads as [] (additive-field convention)', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [] }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    await expect(client.heartbeat(payload)).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: [],
      pendingFlags: [],
    })
  })

  test('the reply carries plan + entitlements verbatim (add-billing: the device learns its plan at each contact)', async () => {
    const entitlements = {
      emailNotices: true,
      backup: true,
      attachments: true,
      watchEmails: true,
      hostedAi: true,
    }
    const fake = new FakeFetch(() =>
      jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [], plan: 'solo', entitlements }),
    )
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    await expect(client.heartbeat(payload)).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: [],
      pendingFlags: [],
      plan: 'solo',
      entitlements,
    })
  })

  test('a lagging backend omitting plan/entitlements reads them as undefined — never as defaults', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const reply = await client.heartbeat(payload)
    expect(reply.plan).toBeUndefined()
    expect(reply.entitlements).toBeUndefined()
  })

  test('a malformed plan name or partial entitlements object is rejected (undefined, never guessed)', async () => {
    const fake = new FakeFetch(() =>
      jsonResponse(200, {
        withdrawnWorkflows: [],
        pendingFlags: [],
        plan: 'enterprise',
        entitlements: { emailNotices: true, backup: true },
      }),
    )
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const reply = await client.heartbeat(payload)
    expect(reply.plan).toBeUndefined() // not in the pinned union
    expect(reply.entitlements).toBeUndefined() // partial flags are not a shape to trust
  })

  test('a 402 on the heartbeat is parsed honestly but the endpoint is never gated: 200 answers for every plan', async () => {
    // The contract row (device-sync spec): heartbeats MUST be accepted for
    // every plan. This test pins the PARSING only — a misbehaving backend's
    // 402 would map to the typed kind like any other status, and the sync
    // loop's unpair guards (401/410) cannot see it.
    const fake = new FakeFetch(() => jsonResponse(402, { error: 'plan-required', entitlement: 'backup' }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    const error = await client.heartbeat(payload).catch((e: unknown) => e)
    expect((error as BackendError).kind).toBe('plan-required')
    expect(isPlanRequiredError(error, 'backup')).toBe(true)
    expect(isUnauthorizedError(error)).toBe(false)
    expect(isAccountDeletedError(error)).toBe(false)
  })

  test('retryableFailureReason keeps the outcome unions honest across the new kind', () => {
    expect(retryableFailureReason(new BackendError('network', null, 'x'))).toBe('network')
    expect(retryableFailureReason(new BackendError('server', 500, 'x'))).toBe('server')
    expect(retryableFailureReason(new BackendError('rate-limited', 429, 'x'))).toBe('rate-limited')
    expect(retryableFailureReason(new BackendError('bad-request', 400, 'x'))).toBe('bad-request')
    // Everything else — including the plan answer — reads as the generic
    // retryable bucket; the loops that can receive a 402 intercept it first.
    expect(retryableFailureReason(new BackendError('plan-required', 402, 'x', 'backup'))).toBe('network')
    expect(retryableFailureReason(new BackendError('unauthorized', 401, 'x'))).toBe('network')
    expect(retryableFailureReason(new TypeError('fetch failed'))).toBe('network')
  })

  test('a lagging backend answering the legacy 204 reads as "nothing withdrawn", no pending flags', async () => {
    const fake = new FakeFetch(() => new Response(undefined, { status: 204 }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })
    await expect(client.heartbeat(payload)).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: [],
      pendingFlags: [],
    })
  })

  test('a 200 reply without a withdrawnWorkflows list is a server error; any other status is a BackendError', async () => {
    const noList = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: new FakeFetch(() => jsonResponse(200, {})).fetch,
    })
    const listError = await noList.heartbeat(payload).catch((e: unknown) => e)
    expect((listError as BackendError).kind).toBe('server')

    for (const status of [400, 401, 429, 500]) {
      const fake = new FakeFetch(() => new Response(undefined, { status }))
      const client = createBackendClient({
        backendUrl: 'https://backend.test',
        token: async () => 'tok-1',
        fetch: fake.fetch,
      })
      const error = await client.heartbeat(payload).catch((e: unknown) => e)
      expect((error as BackendError).name).toBe('BackendError')
      expect((error as BackendError).status).toBe(status)
    }
  })

  test('no stored token throws unauthorized WITHOUT calling', async () => {
    const fake = new FakeFetch(() => new Response(undefined, { status: 204 }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', fetch: fake.fetch })
    const error = await client.heartbeat(payload).catch((e: unknown) => e)
    expect((error as BackendError).kind).toBe('unauthorized')
    expect(fake.calls).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* Stored → wire mapping                                                */
/* ------------------------------------------------------------------ */

describe('toIngestEntry (the contract the backend wave must match)', () => {
  /** The ONLY keys a wire log entry may carry — the strictObject field set (add-repair-flow task 1.1 adds matchedRole/matchedName; task 1.2 rides outcome). */
  const WIRE_LOG_KEYS = [
    'stepId',
    'type',
    'status',
    'startedAt',
    'finishedAt',
    'locatorMatched',
    'matchedRole',
    'matchedName',
    'checks',
    'warnings',
    'error',
    'outcome',
  ] as const
  const WIRE_CHECK_KEYS = ['name', 'passed', 'expected'] as const

  function assertWireLogCarriesNoPageContent(log: NonNullable<RunResultWireEntry | null>['log']): void {
    for (const entry of log) {
      for (const key of Object.keys(entry)) {
        expect(WIRE_LOG_KEYS, `wire log entry leaked a "${key}" field`).toContain(key)
      }
      for (const check of entry.checks) {
        for (const key of Object.keys(check)) {
          expect(WIRE_CHECK_KEYS, `wire check leaked a "${key}" field`).toContain(key)
        }
      }
    }
  }

  test('run-result entries serialize the pinned field names', () => {
    const wire = toIngestEntry(makeStoredRunResult())
    expect(wire).not.toBeNull()
    expect(wire).toEqual({
      id: 'entry-1',
      runId: 'run-1',
      workflowClientId: 'wf_monthly',
      workflowName: 'Download monthly statement',
      status: 'succeeded',
      startedAt: '2026-11-25T08:00:01.000Z',
      finishedAt: '2026-11-25T08:00:05.000Z',
      scheduledDueTime: '2026-11-25T08:00:00.000Z',
      triggerKind: 'schedule',
      noticeWanted: true,
      log: [
        {
          stepId: 's1',
          type: 'navigate',
          status: 'passed',
          startedAt: '2026-11-25T08:00:01.000Z',
          finishedAt: '2026-11-25T08:00:02.000Z',
          locatorMatched: null,
          matchedRole: null,
          matchedName: null,
          checks: [],
        },
      ],
    })
  })

  test('the log maps stored → wire field by field (the drift that broke every ingest)', () => {
    // A stored entry with every optional piece of interpreter metadata.
    const stored = makeStoredRunResult({
      id: 'entry-full',
      log: [
        {
          stepId: 's2',
          type: 'click',
          status: 'warned',
          locatorMatched: 'css=a.next',
          checkResults: [
            { check: 'textVisible', passed: true, expected: 'Next' },
            { check: 'fieldEquals', passed: false }, // expected absent in the doc
          ],
          warnings: ['fallback locator "css=a.next" matched at position 2 of 2'],
          startedAt: '2026-11-25T08:00:03.000Z',
          endedAt: '2026-11-25T08:00:04.000Z',
        },
      ],
    })
    const wire = toRunResultWireEntry(stored)
    expect(wire?.log).toEqual([
      {
        stepId: 's2',
        type: 'click', // recorded by the machine, mapped verbatim
        status: 'warned',
        locatorMatched: 'css=a.next',
        matchedRole: null, // add-repair-flow task 1.1: materialised nullable, like locatorMatched
        matchedName: null,
        checks: [
          { name: 'textVisible', passed: true, expected: 'Next' }, // checkResults[].check → checks[].name
          { name: 'fieldEquals', passed: false }, // expected omitted when undefined (strictObject-clean)
        ],
        warnings: ['fallback locator "css=a.next" matched at position 2 of 2'], // passthrough
        startedAt: '2026-11-25T08:00:03.000Z',
        finishedAt: '2026-11-25T08:00:04.000Z', // endedAt → finishedAt
      },
    ])
    assertWireLogCarriesNoPageContent(wire?.log ?? [])
  })

  test('a stored entry without checks/warnings maps to empty checks, null locator, NO warnings key', () => {
    const wire = toRunResultWireEntry(makeStoredRunResult())
    expect(wire?.log).toEqual([
      {
        stepId: 's1',
        type: 'navigate',
        status: 'passed',
        startedAt: '2026-11-25T08:00:01.000Z',
        finishedAt: '2026-11-25T08:00:02.000Z',
        locatorMatched: null,
        matchedRole: null,
        matchedName: null,
        checks: [],
      },
    ])
    expect('warnings' in (wire?.log[0] ?? {})).toBe(false) // strictObject-clean: absent, not []
  })

  test('watch-result fields map verbatim and stay ABSENT without them (add-watch-workflows task 3.2)', () => {
    // A changes check with declared lines: all three fields ride.
    const changed = toRunResultWireEntry(
      makeStoredRunResult({
        id: 'entry-watch',
        changeCount: 3,
        changeLines: ['Street fair on Saturday', 'removed: Old item'],
      }),
    )
    expect(changed).toMatchObject({
      changeCount: 3,
      changeLines: ['Street fair on Saturday', 'removed: Old item'],
    })
    expect('baselineSavedCount' in (changed ?? {})).toBe(false) // not a baseline

    // A baseline check: the marker rides, no lines.
    const baseline = toRunResultWireEntry(
      makeStoredRunResult({ id: 'entry-baseline', changeCount: 0, baselineSavedCount: 7 }),
    )
    expect(baseline).toMatchObject({ changeCount: 0, baselineSavedCount: 7 })
    expect('changeLines' in (baseline ?? {})).toBe(false)

    // A plain fetch result (or a Watch run whose compare never passed):
    // NONE of the fields appear — the strictObject backend would 400 otherwise.
    const plain = toRunResultWireEntry(makeStoredRunResult())
    expect('changeCount' in (plain ?? {})).toBe(false)
    expect('baselineSavedCount' in (plain ?? {})).toBe(false)
    expect('changeLines' in (plain ?? {})).toBe(false)
  })

  test('entries stored by OLD builds (no type on the log) read as type "unknown"', () => {
    // JSON round-trip of what a pre-type build stored: no `type` anywhere.
    const legacyStored = JSON.parse(
      JSON.stringify({
        ...makeStoredRunResult({ id: 'entry-legacy-log' }),
        log: [
          {
            stepId: 's1',
            status: 'passed',
            startedAt: '2026-11-25T08:00:01.000Z',
            endedAt: '2026-11-25T08:00:02.000Z',
          },
        ],
      }),
    ) as RunResultOutboxEntry
    const wire = toRunResultWireEntry(legacyStored)
    expect(wire?.log[0]?.type).toBe('unknown') // wire requires type min(1)
    expect(wire?.log[0]?.finishedAt).toBe('2026-11-25T08:00:02.000Z')
  })

  test('waiting entries keep finishedAt null and device on-demand maps to triggerKind on-demand', () => {
    const waiting = toRunResultWireEntry(
      makeStoredRunResult({
        id: 'entry-wait',
        summary: { status: 'sign-in-requested' },
        finishedAt: null,
        noticeWanted: false,
        triggerKind: 'scheduled',
        log: [],
        // add-soak-evidence-report (task 1.1): the waiting page's origin
        // rides the stored waiting entry.
        waitingOrigin: 'https://bank.example',
      }),
    )
    expect(waiting).not.toBeNull()
    expect(waiting?.finishedAt).toBeNull()
    expect(waiting?.noticeWanted).toBe(false)
    expect(waiting?.status).toBe('sign-in-requested')
    expect(waiting?.waitingOrigin).toBe('https://bank.example')

    // A terminal entry carries no wait — no origin either.
    const onDemand = toRunResultWireEntry(makeStoredRunResult({ triggerKind: 'on-demand', scheduledDueTime: null }))
    expect(onDemand?.triggerKind).toBe('on-demand')
    expect(onDemand?.scheduledDueTime).toBeNull()
    expect('waitingOrigin' in (onDemand ?? {})).toBe(false)
  })

  test('download steps map the structured capture method; other steps never carry one (add-soak-evidence-report task 1.1)', () => {
    const wire = toRunResultWireEntry(
      makeStoredRunResult({
        id: 'entry-download',
        log: [
          {
            stepId: 's1',
            type: 'download',
            status: 'passed',
            startedAt: '2026-11-25T08:00:01.000Z',
            endedAt: '2026-11-25T08:00:09.000Z',
            captureMethod: 'watch',
          },
        ],
      }),
    )
    expect(wire?.log[0]?.captureMethod).toBe('watch')

    // A navigate entry (no captureMethod on the stored shape) maps without
    // the field — the strictObject backend rejects it on non-download steps.
    const plain = toRunResultWireEntry(makeStoredRunResult({ id: 'entry-plain' }))
    expect('captureMethod' in (plain?.log[0] ?? {})).toBe(false)
  })

  test('skipped-superseded carries supersededBy; other statuses never do (pinned contract, task 2.1)', () => {
    const superseded = toRunResultWireEntry(
      makeStoredRunResult({
        summary: { status: 'skipped-superseded', endedAt: '2026-11-25T08:00:05.000Z' },
        supersededBy: {
          id: 'wf_monthly@2026-12-25T08:00:00.000Z',
          dueTimeIso: '2026-12-25T08:00:00.000Z',
        },
      }),
    )
    expect(superseded?.status).toBe('skipped-superseded')
    expect(superseded?.supersededBy).toEqual({
      id: 'wf_monthly@2026-12-25T08:00:00.000Z',
      dueTimeIso: '2026-12-25T08:00:00.000Z',
    })

    // The field is present ONLY on skipped-superseded — even when a buggy
    // entry (or a future format) carries one elsewhere.
    const succeeded = toRunResultWireEntry(
      makeStoredRunResult({
        supersededBy: {
          id: 'wf_monthly@2026-12-25T08:00:00.000Z',
          dueTimeIso: '2026-12-25T08:00:00.000Z',
        },
      }),
    )
    expect(succeeded?.supersededBy).toBeUndefined()
    expect('supersededBy' in (succeeded ?? {})).toBe(false)
  })

  test('sign-in-email entries ride the union untouched', () => {
    const stored: OutboxEntry = {
      kind: 'sign-in-email',
      id: 'sign-in-email:run:2026-11-25T08:00:00.000Z',
      attempts: 2,
      queuedAt: '2026-11-25T08:00:00.000Z',
      payload: { sites: ['portal.example'], reason: 'run', raisedAt: '2026-11-25T08:00:00.000Z' },
    }
    expect(toIngestEntry(stored)).toEqual({
      id: 'sign-in-email:run:2026-11-25T08:00:00.000Z',
      kind: 'sign-in-email',
      payload: { sites: ['portal.example'], reason: 'run', raisedAt: '2026-11-25T08:00:00.000Z' },
    })
  })

  test('internal statuses (never recorded) are undeliverable, and pre-8.2 JSON gets honest defaults', () => {
    expect(toRunResultWireEntry(makeStoredRunResult({ summary: { status: 'running' } }))).toBeNull()
    expect(toRunResultWireEntry(makeStoredRunResult({ summary: { status: 'queued' } }))).toBeNull()

    // A legacy entry as an older build would have written it (JSON round-trip).
    const legacy = JSON.parse(
      JSON.stringify({
        id: 'legacy-1',
        runId: 'run-1',
        workflowId: 'wf_monthly',
        summary: { status: 'succeeded', endedAt: '2026-11-25T08:00:05.000Z' },
        attempts: 0,
        queuedAt: '2026-11-25T08:00:05.000Z',
      }),
    ) as RunResultOutboxEntry
    const wire = toRunResultWireEntry(legacy)
    expect(wire).toEqual({
      id: 'legacy-1',
      runId: 'run-1',
      workflowClientId: 'wf_monthly',
      workflowName: 'wf_monthly', // the client id is the honest fallback name
      status: 'succeeded',
      startedAt: '2026-11-25T08:00:05.000Z', // falls back to the queue moment
      finishedAt: '2026-11-25T08:00:05.000Z', // from the terminal summary
      scheduledDueTime: null,
      triggerKind: 'on-demand', // unknowable from a legacy entry
      noticeWanted: true, // terminal default (task 8.4)
      log: [],
    })
  })
})

/* ------------------------------------------------------------------ */
/* resolveScheduleOwner (harden-run-correctness task 5.2, decision 8)  */
/* ------------------------------------------------------------------ */

describe('resolveScheduleOwner', () => {
  const OWNERS = {
    wf_mine: { deviceId: 'dev-here', deviceName: 'This PC' },
    wf_foreign: { deviceId: 'dev-there', deviceName: 'Laptop A' },
    wf_unnamed: { deviceId: 'dev-there', deviceName: '' },
  }

  test('no map entry (or no map — pre-ownership payloads) means owned here', () => {
    expect(resolveScheduleOwner(OWNERS, 'wf_unknown', 'dev-here')).toEqual({ ownedHere: true })
    expect(resolveScheduleOwner(undefined, 'wf_mine', 'dev-here')).toEqual({ ownedHere: true })
  })

  test('this device owning the schedule is ownedHere with the name dropped', () => {
    expect(resolveScheduleOwner(OWNERS, 'wf_mine', 'dev-here')).toEqual({ ownedHere: true })
  })

  test('a foreign owner is not ownedHere and carries its device name', () => {
    expect(resolveScheduleOwner(OWNERS, 'wf_foreign', 'dev-here')).toEqual({
      ownedHere: false,
      deviceName: 'Laptop A',
    })
  })

  test('a foreign owner with an EMPTY name omits the name (nothing to show)', () => {
    expect(resolveScheduleOwner(OWNERS, 'wf_unnamed', 'dev-here')).toEqual({ ownedHere: false })
  })

  test('an unpaired device (undefined id) never reads as the owner', () => {
    expect(resolveScheduleOwner(OWNERS, 'wf_mine', undefined)).toEqual({
      ownedHere: false,
      deviceName: 'This PC',
    })
  })
})

/* ------------------------------------------------------------------ */
/* uploadAttachment (add-email-file-attachments task 3.2)               */
/* ------------------------------------------------------------------ */

describe('uploadAttachment', () => {
  test('POSTs the PINNED body to /api/v1/runs/attachments with the device token and returns accepted', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { accepted: true }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })

    const result = await client.uploadAttachment({
      runId: 'run-1',
      stepId: 's2',
      filename: 'statement.pdf',
      mime: 'application/pdf',
      bytesBase64: 'JVBERi0=',
    })

    expect(result).toEqual({ accepted: true })
    expect(fake.calls).toHaveLength(1)
    expect(fake.last?.url).toBe('https://backend.test/api/v1/runs/attachments')
    expect(fake.last?.init?.method).toBe('POST')
    const headers = fake.last?.init?.headers as Record<string, string>
    expect(headers.authorization).toBe('Bearer tok-1')
    expect(headers['content-type']).toBe('application/json')
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual({
      runId: 'run-1',
      stepId: 's2',
      filename: 'statement.pdf',
      mime: 'application/pdf',
      bytesBase64: 'JVBERi0=',
    })
  })

  test('413 maps to the typed too-large kind (the second guard behind the device cap)', async () => {
    const fake = new FakeFetch(() => jsonResponse(413, { error: 'attachment-too-large' }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })

    const error = await client
      .uploadAttachment({
        runId: 'run-1',
        stepId: 's2',
        filename: 'big.pdf',
        mime: 'application/pdf',
        bytesBase64: 'AA==',
      })
      .catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(BackendError)
    expect((error as BackendError).kind).toBe('too-large')
    expect((error as BackendError).status).toBe(413)
    expect(backendErrorText(error)).toContain('10 MB')
  })

  test('401 maps to unauthorized and 404 run-not-found to bad-request (both keep the queued entry upstream)', async () => {
    const unauthorized = new FakeFetch(() => jsonResponse(401, { error: 'unauthorized' }))
    const revoked = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: unauthorized.fetch,
    })
    await expect(
      revoked.uploadAttachment({
        runId: 'run-1',
        stepId: 's2',
        filename: 'f',
        mime: 'text/plain',
        bytesBase64: '',
      }),
    ).rejects.toMatchObject({ kind: 'unauthorized', status: 401 })

    const notFound = new FakeFetch(() => jsonResponse(404, { error: 'run-not-found' }))
    const missing = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: notFound.fetch,
    })
    await expect(
      missing.uploadAttachment({
        runId: 'run-1',
        stepId: 's2',
        filename: 'f',
        mime: 'text/plain',
        bytesBase64: '',
      }),
    ).rejects.toMatchObject({ kind: 'bad-request', status: 404 })
  })

  test('an unpaired device (no token) throws WITHOUT calling the endpoint', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, { accepted: true }))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => null,
      fetch: fake.fetch,
    })

    await expect(
      client.uploadAttachment({
        runId: 'run-1',
        stepId: 's2',
        filename: 'f',
        mime: 'text/plain',
        bytesBase64: '',
      }),
    ).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(fake.calls).toHaveLength(0)
  })

  test('a 200 without accepted:true is a server error (the reply did not acknowledge)', async () => {
    const fake = new FakeFetch(() => jsonResponse(200, {}))
    const client = createBackendClient({
      backendUrl: 'https://backend.test',
      token: async () => 'tok-1',
      fetch: fake.fetch,
    })

    await expect(
      client.uploadAttachment({
        runId: 'run-1',
        stepId: 's2',
        filename: 'f',
        mime: 'text/plain',
        bytesBase64: '',
      }),
    ).rejects.toMatchObject({ kind: 'server', status: 200 })
  })
})

/* ------------------------------------------------------------------ */
/* The chat-connector endpoints (add-chat-connector, pinned contracts   */
/* 1–4)                                                                 */
/* ------------------------------------------------------------------ */

describe('the connector endpoints', () => {
  test('shareRecording POSTs the PINNED body to /api/v1/connector/recordings and accepts the 201 reply', async () => {
    // `text` must ride VERBATIM — the privacy spec's byte-identical preview
    // scenario — so the pinned body is asserted field by field.
    const fake = new FakeFetch(() => jsonResponse(201, { recordingId: 'rec_1', createdAt: '2026-12-10T08:00:00.000Z' }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: fake.fetch })

    const result = await client.shareRecording({ workflowClientId: 'wf_1', name: 'Monthly report', text: 'the exact previewed payload' })

    expect(result).toEqual({ recordingId: 'rec_1', createdAt: '2026-12-10T08:00:00.000Z' })
    expect(fake.last?.url).toBe('https://backend.test/api/v1/connector/recordings')
    expect(fake.last?.init?.method).toBe('POST')
    expect((fake.last?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')
    expect(JSON.parse(String(fake.last?.init?.body))).toEqual({
      workflowClientId: 'wf_1',
      name: 'Monthly report',
      text: 'the exact previewed payload',
    })
  })

  test('listConnectorDrafts GETs /api/v1/connector/drafts with the bearer token; a non-array drafts is a server error', async () => {
    const drafts = [{ id: 'd1', recordingId: 'rec_1', workflowClientId: 'wf_1', document: { id: 'wf_1' }, createdAt: '2026-12-10T08:00:00.000Z' }]
    const fake = new FakeFetch(() => jsonResponse(200, { drafts }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: fake.fetch })

    await expect(client.listConnectorDrafts()).resolves.toEqual({ drafts })
    expect(fake.last?.url).toBe('https://backend.test/api/v1/connector/drafts')
    expect(fake.last?.init?.method).toBe('GET')
    expect((fake.last?.init?.headers as Record<string, string>).authorization).toBe('Bearer tok-1')

    const malformed = new FakeFetch(() => jsonResponse(200, {}))
    const lying = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: malformed.fetch })
    await expect(lying.listConnectorDrafts()).rejects.toMatchObject({ kind: 'server', status: 200 })
  })

  test('ackConnectorDrafts POSTs `{ ids }` to /api/v1/connector/drafts/ack; deleteSharedRecording DELETEs by id', async () => {
    const ack = new FakeFetch(() => jsonResponse(200, { ok: true }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: ack.fetch })
    await expect(client.ackConnectorDrafts(['d1', 'd2'])).resolves.toEqual({ ok: true })
    expect(ack.last?.url).toBe('https://backend.test/api/v1/connector/drafts/ack')
    expect(ack.last?.init?.method).toBe('POST')
    expect(JSON.parse(String(ack.last?.init?.body))).toEqual({ ids: ['d1', 'd2'] })

    const del = new FakeFetch(() => jsonResponse(200, { ok: true }))
    const deleting = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: del.fetch })
    await expect(deleting.deleteSharedRecording('rec_1')).resolves.toEqual({ ok: true })
    expect(del.last?.url).toBe('https://backend.test/api/v1/connector/recordings/rec_1')
    expect(del.last?.init?.method).toBe('DELETE')
  })

  test('the pinned error paths degrade as typed errors: 401 unauthorized, 410 account-deleted, no token → no call', async () => {
    const unauthorized = new FakeFetch(() => jsonResponse(401, { error: 'unauthorized' }))
    const revoked = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: unauthorized.fetch })
    await expect(revoked.shareRecording({ workflowClientId: 'wf_1', name: 'n', text: 't' })).rejects.toMatchObject({
      kind: 'unauthorized',
      status: 401,
    })

    const deleted = new FakeFetch(() => jsonResponse(410, { error: 'account-deleted' }))
    const gone = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: deleted.fetch })
    await expect(gone.listConnectorDrafts()).rejects.toMatchObject({ kind: 'account-deleted', status: 410 })

    const unpaired = new FakeFetch(() => jsonResponse(200, { ok: true }))
    const noToken = createBackendClient({ backendUrl: 'https://backend.test', token: async () => null, fetch: unpaired.fetch })
    await expect(noToken.ackConnectorDrafts(['d1'])).rejects.toMatchObject({ kind: 'unauthorized' })
    await expect(noToken.deleteSharedRecording('rec_1')).rejects.toMatchObject({ kind: 'unauthorized' })
    expect(unpaired.calls).toHaveLength(0) // nothing unauthenticated ever left
  })

  test('a 201 without recordingId/createdAt is a server error (the reply did not acknowledge)', async () => {
    const fake = new FakeFetch(() => jsonResponse(201, { recordingId: 'rec_1' }))
    const client = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: fake.fetch })
    await expect(client.shareRecording({ workflowClientId: 'wf_1', name: 'n', text: 't' })).rejects.toMatchObject({
      kind: 'server',
      status: 201,
    })
  })

  test('the heartbeat reply carries the additive pendingDrafts count; a lagging backend omits it', async () => {
    const withCount = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [], pendingDrafts: 2 }))
    const counting = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: withCount.fetch })
    await expect(counting.heartbeat({ nextDue: [], missing: [] })).resolves.toEqual({
      ok: true,
      withdrawnWorkflows: [],
      pendingFlags: [],
      pendingDrafts: 2,
    })

    const without = new FakeFetch(() => jsonResponse(200, { withdrawnWorkflows: [], pendingFlags: [] }))
    const lagging = createBackendClient({ backendUrl: 'https://backend.test', token: async () => 'tok-1', fetch: without.fetch })
    const reply = await lagging.heartbeat({ nextDue: [], missing: [] })
    expect(reply.pendingDrafts).toBeUndefined() // never guessed — the pull simply does not run
  })
})
