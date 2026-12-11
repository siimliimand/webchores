/**
 * API client tests: the defensive response parsers (happy shapes, missing
 * optionals, unrecognisable envelopes) and the fetch wrappers against an
 * injected fake fetch (paths, methods, query building, error mapping).
 */

import { describe, expect, test } from 'vitest'
import {
  ApiError,
  createApiClient,
  isAuthError,
  parseAutonomy,
  parseChecks,
  parseCheckoutUrl,
  parseConnectorApps,
  parseConsentRedirect,
  parseDevices,
  parseOk,
  parsePairingCode,
  parsePortalUrl,
  parseRun,
  parseRunFlag,
  parseRuns,
  parseSettings,
  parseWorkflowAudit,
  parseWorkflows,
  postConsentDecision,
  type RunWithLogs,
  type WorkflowSummary,
} from './api'

/* ------------------------------------------------------------------ */
/* Parsers                                                             */
/* ------------------------------------------------------------------ */

const workflowRow: WorkflowSummary = {
  id: 'w-1',
  clientId: 'client-1',
  name: 'Check portal',
  activeVersion: 3,
  lastRun: { id: 'r-1', status: 'succeeded', startedAt: '2026-11-26T10:00:00Z', finishedAt: '2026-11-26T10:00:05Z' },
  autonomy: null,
}

describe('parseWorkflows', () => {
  test('a well-formed envelope parses, including a null lastRun and null version', () => {
    const parsed = parseWorkflows({
      workflows: [
        workflowRow,
        { id: 'w-2', clientId: 'c-2', name: 'Never run', activeVersion: null, lastRun: null, autonomy: null },
      ],
    })
    expect(parsed).toEqual([
      workflowRow,
      { id: 'w-2', clientId: 'c-2', name: 'Never run', activeVersion: null, lastRun: null, autonomy: null },
    ])
  })

  test('autonomy parses tolerantly: { level } kept, absent/malformed → null (legacy rows)', () => {
    expect(parseWorkflows({ workflows: [{ ...workflowRow, autonomy: { level: 3 } }] })?.at(0)?.autonomy).toEqual({ level: 3 })
    expect(parseAutonomy(undefined)).toBeNull()
    expect(parseAutonomy({ level: 'two' })).toBeNull()
    expect(parseAutonomy({ level: Number.NaN })).toBeNull()
    expect(parseAutonomy({ level: 2, extra: 'ignored' })).toEqual({ level: 2 })
    expect(parseAutonomy('junk')).toBeNull()
  })

  test('missing lastRun fields degrade honestly: bad lastRun becomes null, but bad row fails the whole envelope', () => {
    expect(parseWorkflows({ workflows: [{ ...workflowRow, lastRun: { id: 'r' } }] })?.at(0)?.lastRun).toBeNull()
    expect(parseWorkflows({ workflows: [{ id: 'w-1' }] })).toBeNull()
  })

  test('a non-envelope body is null', () => {
    expect(parseWorkflows(null)).toBeNull()
    expect(parseWorkflows({ nope: true })).toBeNull()
    expect(parseWorkflows({ workflows: 'nope' })).toBeNull()
  })
})

const runRow: RunWithLogs = {
  id: 'r-1',
  clientRunId: 'client-run-1',
  deviceId: 'd-1',
  status: 'succeeded',
  triggerKind: 'schedule',
  scheduledDueTime: '2026-11-26T10:00:00Z',
  startedAt: '2026-11-26T10:00:01Z',
  finishedAt: '2026-11-26T10:00:05Z',
  supersededBy: null,
  logs: [
    {
      seq: 0,
      stepId: 'open',
      type: 'navigate',
      status: 'succeeded',
      startedAt: '2026-11-26T10:00:01Z',
      finishedAt: '2026-11-26T10:00:02Z',
      locatorMatched: 'main',
      checks: [],
      error: null,
    },
  ],
}

describe('parseRuns / parseRun', () => {
  test('a page of runs parses with their logs', () => {
    expect(parseRuns({ runs: [runRow] })).toEqual([runRow])
    expect(parseRun(runRow)).toEqual(runRow)
  })

  test('checks arrive as the defensive check rows; malformed entries dropped', () => {
    const run = parseRun({
      ...runRow,
      logs: [{ ...runRow.logs[0], checks: [{ name: 'price', passed: true, expected: '42' }, { name: 'bad' }, 'junk'] }],
    })
    expect(run?.logs[0]?.checks).toEqual([{ name: 'price', passed: true, expected: '42' }])
  })

  test('scheduledDueTime/finishedAt/locator/error are nullable, logs default empty', () => {
    const run = parseRun({
      id: 'r', clientRunId: 'c', deviceId: 'd', status: 'sign-in-requested', triggerKind: 'on-demand',
      startedAt: '2026-11-26T10:00:00Z', logs: 'not-an-array',
    })
    expect(run).toEqual({
      id: 'r', clientRunId: 'c', deviceId: 'd', status: 'sign-in-requested', triggerKind: 'on-demand',
      scheduledDueTime: null, startedAt: '2026-11-26T10:00:00Z', finishedAt: null, supersededBy: null, logs: [],
    })
  })

  test('supersededBy parses tolerantly: present → ref, absent/malformed → null', () => {
    const ref = { id: 'wf-1|2026-12-08T08:00Z', dueTimeIso: '2026-12-08T08:00:00.000Z' }
    expect(parseRun({ ...runRow, status: 'skipped-superseded', supersededBy: ref })?.supersededBy).toEqual(ref)
    // Rows from before the field existed parse as null.
    expect(parseRun({ ...runRow })?.supersededBy).toBeNull()
    // A malformed ref is null, never a half-guess.
    expect(parseRun({ ...runRow, supersededBy: { id: 'only-id' } })?.supersededBy).toBeNull()
    expect(parseRun({ ...runRow, supersededBy: 'junk' })?.supersededBy).toBeNull()
  })

  test('an awaiting-device synthetic row parses with the tolerant shape (no logs, no run uuid)', () => {
    const awaiting = parseRun({
      id: 'awaiting:er-1', clientRunId: 'wf-1|2026-12-01T08:00Z', deviceId: 'd-1', status: 'awaiting-device',
      triggerKind: 'schedule', scheduledDueTime: '2026-12-01T08:00:00.000Z', startedAt: '2026-12-01T08:00:00.000Z',
      finishedAt: null, supersededBy: null, logs: [],
    })
    expect(awaiting).not.toBeNull()
    expect(awaiting!.status).toBe('awaiting-device')
  })

  test('missing required fields are null, never guessed', () => {
    expect(parseRun({ id: 'r' })).toBeNull()
    expect(parseRuns({ runs: [{ id: 'r' }] })).toBeNull()
    expect(parseRuns(null)).toBeNull()
  })
})

describe('parseChecks', () => {
  test('name+passed kept, expected only when a string, junk dropped, non-array → []', () => {
    expect(parseChecks([{ name: 'a', passed: false, expected: 'x' }, { name: 'b', passed: true }, { name: 3, passed: true }, null])).toEqual([
      { name: 'a', passed: false, expected: 'x' },
      { name: 'b', passed: true },
    ])
    expect(parseChecks('nope')).toEqual([])
    expect(parseChecks(undefined)).toEqual([])
  })
})

describe('parseDevices / parsePairingCode / parseOk', () => {
  test('devices parse with all five fields; anything missing fails the envelope', () => {
    const row = { id: 'd-1', name: 'Browser extension', createdAt: '2026-11-01T00:00:00Z', lastSeenAt: '2026-11-26T09:00:00Z', status: 'active' }
    expect(parseDevices({ devices: [row] })).toEqual([row])
    expect(parseDevices({ devices: [{ ...row, status: undefined }] })).toBeNull()
    expect(parseDevices({ devices: [] })).toEqual([])
  })

  test('pairing code parses the XXXX-XXXX code + expiry', () => {
    expect(parsePairingCode({ code: 'ABCD-EFGH', expiresAt: '2026-11-26T14:10:00Z' })).toEqual({
      code: 'ABCD-EFGH',
      expiresAt: '2026-11-26T14:10:00Z',
    })
    expect(parsePairingCode({ code: 'ABCD-EFGH' })).toBeNull()
  })

  test('parseOk reads only a boolean ok', () => {
    expect(parseOk({ ok: true })).toBe(true)
    expect(parseOk({ ok: 'yes' })).toBeNull()
  })
})

describe('parseSettings', () => {
  const ENT = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: false }
  test('the { offlineAlertAfterDays, plan, entitlements } body parses; junk is null, never guessed', () => {
    expect(parseSettings({ offlineAlertAfterDays: 3, plan: 'free', entitlements: ENT })).toEqual({
      offlineAlertAfterDays: 3,
      plan: 'free',
      entitlements: ENT,
    })
    expect(parseSettings({ offlineAlertAfterDays: 14, plan: 'solo', entitlements: ENT })).toEqual({
      offlineAlertAfterDays: 14,
      plan: 'solo',
      entitlements: ENT,
    })
    expect(parseSettings({ offlineAlertAfterDays: '3', plan: 'free', entitlements: ENT })).toBeNull()
    expect(parseSettings({ offlineAlertAfterDays: 3, plan: 'premium', entitlements: ENT })).toBeNull()
    expect(parseSettings({ offlineAlertAfterDays: 3, plan: 'free', entitlements: { emailNotices: true } })).toBeNull()
    expect(parseSettings({ offlineAlertAfterDays: 3, plan: 'free' })).toBeNull()
    expect(parseSettings({})).toBeNull()
    expect(parseSettings(null)).toBeNull()
  })
})

describe('parseRunFlag', () => {
  const flagRow = {
    id: 'f-1',
    runId: 'r-1',
    workflowClientId: 'client-1',
    reason: 'wrong column',
    createdAt: '2026-12-09T10:00:00Z',
  }

  test('the 201 flag row parses; reason is nullable', () => {
    expect(parseRunFlag(flagRow)).toEqual(flagRow)
    expect(parseRunFlag({ ...flagRow, reason: null })).toEqual({ ...flagRow, reason: null })
  })

  test('a missing id/runId/workflowClientId/createdAt is null, never guessed', () => {
    expect(parseRunFlag({ runId: 'r-1', workflowClientId: 'client-1', createdAt: 'x' })).toBeNull()
    expect(parseRunFlag({ ...flagRow, createdAt: 42 })).toBeNull()
    expect(parseRunFlag('junk')).toBeNull()
    expect(parseRunFlag(null)).toBeNull()
  })
})

describe('parseWorkflowAudit', () => {
  const auditRow = {
    id: 'a-1',
    event: 'version-backed-up',
    version: 3,
    actorKind: 'device',
    actorId: 'device-uuid',
    actorName: 'Work laptop',
    detail: null,
    at: '2026-12-10T09:00:00.000Z',
  }

  test('audit rows parse; version and detail are nullable', () => {
    expect(parseWorkflowAudit({ audit: [auditRow] })).toEqual([auditRow])
    expect(parseWorkflowAudit({ audit: [{ ...auditRow, version: null, detail: { fromDeviceId: 'd1', toDeviceId: 'd2' } }] })).toEqual([
      { ...auditRow, version: null, detail: { fromDeviceId: 'd1', toDeviceId: 'd2' } },
    ])
    // A detail with only one id keeps only that id.
    expect(parseWorkflowAudit({ audit: [{ ...auditRow, detail: { fromDeviceId: 'd1' } }] })?.[0]?.detail).toEqual({ fromDeviceId: 'd1' })
  })

  test('a missing id/event/actorKind/actorId/actorName/at fails the whole envelope', () => {
    expect(parseWorkflowAudit({ audit: [{ ...auditRow, actorName: 42 }] })).toBeNull()
    expect(parseWorkflowAudit({ workflows: [] })).toBeNull()
    expect(parseWorkflowAudit('junk')).toBeNull()
    expect(parseWorkflowAudit(null)).toBeNull()
  })
})

describe('parseCheckoutUrl / parsePortalUrl', () => {
  test('the `{ checkoutUrl }` / `{ portalUrl }` bodies parse; junk is null, never guessed', () => {
    expect(parseCheckoutUrl({ checkoutUrl: 'https://buy.paddle.test/x' })).toEqual({ checkoutUrl: 'https://buy.paddle.test/x' })
    expect(parseCheckoutUrl({ checkoutUrl: 42 })).toBeNull()
    expect(parseCheckoutUrl({})).toBeNull()
    expect(parseCheckoutUrl(null)).toBeNull()
    expect(parsePortalUrl({ portalUrl: 'https://paddle.test/portal' })).toEqual({ portalUrl: 'https://paddle.test/portal' })
    expect(parsePortalUrl({ nope: true })).toBeNull()
    expect(parsePortalUrl('junk')).toBeNull()
  })
})

describe('parseConnectorApps / parseConsentRedirect', () => {
  test('the `{ apps: [...] }` envelope parses, including a null lastUsedAt and the vendor', () => {
    expect(
      parseConnectorApps({
        apps: [
          {
            clientId: 'mcp_1',
            clientName: 'Claude',
            vendor: 'claude',
            createdAt: '2026-12-09T10:00:00Z',
            lastUsedAt: null,
          },
          {
            clientId: 'mcp_2',
            clientName: 'Chat app',
            vendor: null,
            createdAt: '2026-12-08T10:00:00Z',
            lastUsedAt: '2026-12-10T11:00:00Z',
          },
        ],
      }),
    ).toEqual([
      { clientId: 'mcp_1', clientName: 'Claude', vendor: 'claude', createdAt: '2026-12-09T10:00:00Z', lastUsedAt: null },
      { clientId: 'mcp_2', clientName: 'Chat app', vendor: null, createdAt: '2026-12-08T10:00:00Z', lastUsedAt: '2026-12-10T11:00:00Z' },
    ])
    // A junk vendor value reads as null — never guessed into a name.
    expect(
      parseConnectorApps({
        apps: [{ clientId: 'mcp_3', clientName: 'X', vendor: 'gemini', createdAt: '2026-12-08T10:00:00Z', lastUsedAt: null }],
      }),
    ).toEqual([{ clientId: 'mcp_3', clientName: 'X', vendor: null, createdAt: '2026-12-08T10:00:00Z', lastUsedAt: null }])
  })

  test('unrecognisable envelopes and rows are null, never guessed', () => {
    expect(parseConnectorApps({ apps: 'junk' })).toBeNull()
    expect(parseConnectorApps({ apps: [{ clientId: 'x' }] })).toBeNull() // missing clientName/createdAt
    expect(parseConnectorApps({ nope: [] })).toBeNull()
    expect(parseConnectorApps(null)).toBeNull()
    expect(parseConnectorApps('junk')).toBeNull()
  })

  test('the consent answer needs `{ redirect: true, url }`; anything else is null', () => {
    expect(parseConsentRedirect({ redirect: true, url: 'https://claude.ai/api/mcp/auth_callback?code=c' })).toEqual({
      redirect: true,
      url: 'https://claude.ai/api/mcp/auth_callback?code=c',
    })
    expect(parseConsentRedirect({ redirect: false, url: 'https://claude.ai/x' })).toBeNull()
    expect(parseConsentRedirect({ redirect: true, url: '' })).toBeNull()
    expect(parseConsentRedirect({ redirect: true })).toBeNull()
    expect(parseConsentRedirect(null)).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Client (fake fetch)                                                 */
/* ------------------------------------------------------------------ */

function fetchWith(handler: (url: string, init: RequestInit) => { status: number; body?: unknown } | undefined) {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const impl = (async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const urlText = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
    calls.push({ url: urlText, init })
    const result = handler(urlText, init)
    const status = result?.status ?? 404
    const body = result?.body
    return new Response(body === undefined ? '' : JSON.stringify(body), {
      status,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  return { impl, calls }
}

function clientWith(impl: typeof fetch) {
  return createApiClient({ fetchImpl: impl, base: '/api/v1' })
}

describe('createApiClient', () => {
  test('listWorkflows GETs /api/v1/workflows and parses the envelope', async () => {
    const { impl } = fetchWith(() => ({ status: 200, body: { workflows: [workflowRow] } }))
    const workflows = await clientWith(impl).listWorkflows()
    expect(workflows).toEqual([workflowRow])
  })

  test('listWorkflowRuns builds the keyset query (limit + before)', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { runs: [runRow] } }))
    const runs = await clientWith(impl).listWorkflowRuns('w-1', { limit: 20, before: '2026-11-26T10:00:05.000Z' })
    expect(runs).toEqual([runRow])
    expect(calls[0]?.url).toBe('/api/v1/workflows/w-1/runs?limit=20&before=2026-11-26T10%3A00%3A05.000Z')
    expect(calls[0]?.init.method).toBe('GET')
  })

  test('getRun fetches /api/v1/runs/:id', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: runRow }))
    expect(await clientWith(impl).getRun('r-1')).toEqual(runRow)
    expect(calls[0]?.url).toBe('/api/v1/runs/r-1')
  })

  test('flagRun POSTs /api/v1/runs/:id/flag with the reason and parses the 201 flag row', async () => {
    const flagRow = { id: 'f-1', runId: 'r-1', workflowClientId: 'client-1', reason: 'wrong column', createdAt: '2026-12-09T10:00:00Z' }
    const { impl, calls } = fetchWith(() => ({ status: 201, body: flagRow }))
    expect(await clientWith(impl).flagRun('r-1', { reason: 'wrong column' })).toEqual(flagRow)
    expect(calls[0]?.url).toBe('/api/v1/runs/r-1/flag')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.body).toBe(JSON.stringify({ reason: 'wrong column' }))
  })

  test('flagRun omits reason from the body when none is given', async () => {
    const { impl, calls } = fetchWith(() => ({
      status: 201,
      body: { id: 'f-1', runId: 'r-1', workflowClientId: 'client-1', reason: null, createdAt: '2026-12-09T10:00:00Z' },
    }))
    await expect(clientWith(impl).flagRun('r-1')).resolves.toMatchObject({ reason: null })
    expect(calls[0]?.init.body).toBe('{}')
  })

  test('flagRun maps the pinned errors honestly: 409 already flagged, 404 unknown run', async () => {
    const { impl } = fetchWith((url) => {
      if (url === '/api/v1/runs/r-already/flag') return { status: 409, body: { error: 'already-flagged' } }
      if (url === '/api/v1/runs/r-unknown/flag') return { status: 404, body: { error: 'not-found' } }
      return undefined
    })
    const client = clientWith(impl)
    await expect(client.flagRun('r-already')).rejects.toMatchObject({ status: 409, code: 'already-flagged' })
    await expect(client.flagRun('r-unknown')).rejects.toMatchObject({ status: 404, code: 'not-found' })
  })

  test('flagRun refuses to guess an unrecognisable 201 body', async () => {
    const { impl } = fetchWith(() => ({ status: 201, body: { id: 'f-1' } }))
    await expect(clientWith(impl).flagRun('r-1')).rejects.toMatchObject({ code: 'invalid-response', status: 201 })
  })

  test('device methods: pairing code POST, list GET, remove DELETE', async () => {
    const { impl, calls } = fetchWith((url, init) => {
      if (url === '/api/v1/devices/pairing-code') return { status: 200, body: { code: 'ABCD-EFGH', expiresAt: '2026-11-26T14:10:00Z' } }
      if (url === '/api/v1/devices') return { status: 200, body: { devices: [] } }
      if (url === '/api/v1/devices/d-1' && init.method === 'DELETE') return { status: 200, body: { ok: true } }
      return undefined
    })
    const client = clientWith(impl)
    expect(await client.issuePairingCode()).toEqual({ code: 'ABCD-EFGH', expiresAt: '2026-11-26T14:10:00Z' })
    expect(await client.listDevices()).toEqual([])
    await expect(client.removeDevice('d-1')).resolves.toBeUndefined()
    expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual([
      'POST /api/v1/devices/pairing-code',
      'GET /api/v1/devices',
      'DELETE /api/v1/devices/d-1',
    ])
  })

  test('settings methods: GET and PUT hit /api/v1/settings with the JSON body', async () => {
    const ENT = { emailNotices: true, backup: true, attachments: true, watchEmails: true, hostedAi: false }
    const { impl, calls } = fetchWith((url, init) => {
      if (url === '/api/v1/settings' && init.method === 'GET')
        return { status: 200, body: { offlineAlertAfterDays: 3, plan: 'free', entitlements: ENT } }
      if (url === '/api/v1/settings' && init.method === 'PUT')
        return { status: 200, body: { offlineAlertAfterDays: 7, plan: 'solo', entitlements: ENT } }
      return undefined
    })
    const client = clientWith(impl)
    expect(await client.getSettings()).toEqual({ offlineAlertAfterDays: 3, plan: 'free', entitlements: ENT })
    expect(await client.putSettings({ offlineAlertAfterDays: 7 })).toEqual({
      offlineAlertAfterDays: 7,
      plan: 'solo',
      entitlements: ENT,
    })
    expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual(['GET /api/v1/settings', 'PUT /api/v1/settings'])
    expect(calls[1]?.init.body).toBe(JSON.stringify({ offlineAlertAfterDays: 7 }))
  })

  test('a JSON error body becomes an ApiError with the backend code and details', async () => {
    const { impl } = fetchWith(() => ({ status: 400, body: { error: 'validation-error', details: { issues: [] } } }))
    const error = await clientWith(impl).listWorkflows().catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 400, code: 'validation-error', details: { issues: [] } })
  })

  test('a non-JSON error body still maps to an honest http-N code', async () => {
    const { impl } = fetchWith(() => ({ status: 500 }))
    await expect(clientWith(impl).listDevices()).rejects.toMatchObject({ status: 500, code: 'http-500' })
  })

  test('a 200 with an unrecognisable body is invalid-response, never a guessed success', async () => {
    const { impl } = fetchWith(() => ({ status: 200, body: { unexpected: true } }))
    await expect(clientWith(impl).listWorkflows()).rejects.toMatchObject({ code: 'invalid-response', status: 200 })
  })

  test('a thrown fetch (network down) is a network-error ApiError', async () => {
    const impl = (async () => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    await expect(clientWith(impl).listDevices()).rejects.toMatchObject({ code: 'network-error', status: 0 })
  })

  test('isAuthError spots the 401 that should send the user to sign-in', async () => {
    const { impl } = fetchWith(() => ({ status: 401, body: { error: 'unauthorized' } }))
    const error = await clientWith(impl).listWorkflows().catch((cause: unknown) => cause)
    expect(isAuthError(error)).toBe(true)
    expect(isAuthError(new Error('nope'))).toBe(false)
  })

  test('deleteRunHistory POSTs /account/delete-runs with no body and parses the counts', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { ok: true, deletedRuns: 12, deletedStepLogs: 340 } }))
    expect(await clientWith(impl).deleteRunHistory()).toEqual({ ok: true, deletedRuns: 12, deletedStepLogs: 340 })
    expect(calls.map((call) => `${call.init.method} ${call.url}`)).toEqual(['POST /api/v1/account/delete-runs'])
  })

  test('deleteRunHistory refuses to guess an unrecognisable 200 body', async () => {
    const { impl } = fetchWith(() => ({ status: 200, body: { ok: 'sure', deletedRuns: 1, deletedStepLogs: 2 } }))
    await expect(clientWith(impl).deleteRunHistory()).rejects.toMatchObject({ code: 'invalid-response' })
  })

  test('deleteAccount POSTs /account/delete with the JSON body and accepts { ok: true }', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { ok: true } }))
    const input = { password: 'pw', totpCode: '123456', confirmation: 'delete my account' }
    await expect(clientWith(impl).deleteAccount(input)).resolves.toBeUndefined()
    expect(calls[0]?.url).toBe('/api/v1/account/delete')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.body).toBe(JSON.stringify(input))
  })

  test('deleteAccount omits totpCode from the body when no code is given', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { ok: true } }))
    await clientWith(impl).deleteAccount({ password: 'pw', confirmation: 'delete my account' })
    expect(calls[0]?.init.body).toBe(JSON.stringify({ password: 'pw', confirmation: 'delete my account' }))
  })

  test('a 403 reauth-failed is an ApiError 403 with the code — NOT an auth error', async () => {
    const { impl } = fetchWith(() => ({ status: 403, body: { error: 'reauth-failed' } }))
    const error = await clientWith(impl)
      .deleteAccount({ password: 'pw', confirmation: 'delete my account' })
      .catch((cause: unknown) => cause)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({ status: 403, code: 'reauth-failed' })
    expect(isAuthError(error)).toBe(false)
  })

  test('exportMyData POSTs /account/export and hands back the blob + attachment filename', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = []
    const impl = (async (url: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      calls.push({ url: typeof url === 'string' ? url : url.toString(), init })
      return new Response('{"about":{}}', {
        status: 200,
        headers: {
          'content-disposition': 'attachment; filename="bwa-export-2026-12-09.json"',
          'content-type': 'application/json',
        },
      })
    }) as typeof fetch
    const exported = await clientWith(impl).exportMyData({ password: 'pw', totpCode: '123456' })
    expect(calls[0]?.url).toBe('/api/v1/account/export')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.body).toBe(JSON.stringify({ password: 'pw', totpCode: '123456' }))
    expect(exported.filename).toBe('bwa-export-2026-12-09.json')
    expect(exported.blob).toBeInstanceOf(Blob)
    await expect(exported.blob.text()).resolves.toBe('{"about":{}}')
  })

  test('exportMyData falls back to bwa-export-<today>.json when the header has no filename', async () => {
    const impl = (async (): Promise<Response> => new Response('{}', { status: 200 })) as typeof fetch
    const exported = await clientWith(impl).exportMyData({ password: 'pw' })
    expect(exported.filename).toBe(`bwa-export-${new Date().toISOString().slice(0, 10)}.json`)
  })

  test('exportMyData maps a non-ok body to ApiError.fromResponse like request() does', async () => {
    const impl = (async (): Promise<Response> =>
      new Response(JSON.stringify({ error: 'reauth-failed' }), { status: 403 })) as typeof fetch
    await expect(clientWith(impl).exportMyData({ password: 'bad' })).rejects.toMatchObject({
      status: 403,
      code: 'reauth-failed',
    })
  })

  test('startCheckout POSTs /api/v1/billing/checkout — {} without a group, the group when given', async () => {
    const { impl, calls } = fetchWith((url) => {
      if (url === '/api/v1/billing/checkout') return { status: 200, body: { checkoutUrl: 'https://buy.paddle.test/x' } }
      return undefined
    })
    const client = clientWith(impl)
    await expect(client.startCheckout()).resolves.toEqual({ checkoutUrl: 'https://buy.paddle.test/x' })
    expect(calls[0]?.url).toBe('/api/v1/billing/checkout')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.body).toBe('{}')
    await expect(client.startCheckout('solo-pilot')).resolves.toEqual({ checkoutUrl: 'https://buy.paddle.test/x' })
    expect(calls[1]?.init.body).toBe(JSON.stringify({ priceGroup: 'solo-pilot' }))
  })

  test('startCheckout maps the pinned errors honestly: 503 not configured, 502 provider error', async () => {
    const notConfigured = clientWith(
      fetchWith(() => ({ status: 503, body: { error: 'billing-not-configured', details: { message: 'no price for solo' } } })).impl,
    )
    await expect(notConfigured.startCheckout()).rejects.toMatchObject({
      status: 503,
      code: 'billing-not-configured',
      details: { message: 'no price for solo' },
    })
    const providerError = clientWith(
      fetchWith(() => ({ status: 502, body: { error: 'billing-provider-error', details: { message: 'paddle unreachable' } } })).impl,
    )
    await expect(providerError.startCheckout('solo')).rejects.toMatchObject({
      status: 502,
      code: 'billing-provider-error',
      details: { message: 'paddle unreachable' },
    })
  })

  test('startCheckout refuses to guess an unrecognisable 200 body', async () => {
    const { impl } = fetchWith(() => ({ status: 200, body: { url: 'https://buy.paddle.test/x' } }))
    await expect(clientWith(impl).startCheckout()).rejects.toMatchObject({ code: 'invalid-response', status: 200 })
  })

  test('openPortal POSTs /api/v1/billing/portal with no body and parses the portal URL', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { portalUrl: 'https://paddle.test/portal' } }))
    await expect(clientWith(impl).openPortal()).resolves.toEqual({ portalUrl: 'https://paddle.test/portal' })
    expect(calls[0]?.url).toBe('/api/v1/billing/portal')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.body).toBeUndefined()
  })

  test('openPortal maps 409 no-billing-profile and 502 billing-provider-error with their codes', async () => {
    const noProfile = clientWith(
      fetchWith(() => ({ status: 409, body: { error: 'no-billing-profile', details: { message: 'start with checkout' } } })).impl,
    )
    await expect(noProfile.openPortal()).rejects.toMatchObject({
      status: 409,
      code: 'no-billing-profile',
      details: { message: 'start with checkout' },
    })
    const providerError = clientWith(
      fetchWith(() => ({ status: 502, body: { error: 'billing-provider-error', details: { message: 'portal mint failed' } } })).impl,
    )
    await expect(providerError.openPortal()).rejects.toMatchObject({ status: 502, code: 'billing-provider-error' })
  })

  test('listConnectorApps GETs /api/v1/connector/apps and parses the envelope', async () => {
    const { impl, calls } = fetchWith(() => ({
      status: 200,
      body: {
        apps: [
          { clientId: 'mcp_1', clientName: 'Claude', vendor: 'claude', createdAt: '2026-12-09T10:00:00Z', lastUsedAt: null },
        ],
      },
    }))
    await expect(clientWith(impl).listConnectorApps()).resolves.toEqual([
      { clientId: 'mcp_1', clientName: 'Claude', vendor: 'claude', createdAt: '2026-12-09T10:00:00Z', lastUsedAt: null },
    ])
    expect(calls[0]?.url).toBe('/api/v1/connector/apps')
    expect(calls[0]?.init.method).toBe('GET')
  })

  test('revokeConnectorApp DELETEs /api/v1/connector/apps/:clientId (encoded) and the 404 keeps its code', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { ok: true } }))
    await expect(clientWith(impl).revokeConnectorApp('mcp x/1')).resolves.toBeUndefined()
    expect(calls[0]?.url).toBe('/api/v1/connector/apps/mcp%20x%2F1')
    expect(calls[0]?.init.method).toBe('DELETE')
    const gone = clientWith(fetchWith(() => ({ status: 404, body: { error: 'connector-app-not-found' } })).impl)
    await expect(gone.revokeConnectorApp('mcp_gone')).rejects.toMatchObject({ status: 404, code: 'connector-app-not-found' })
  })
})

describe('postConsentDecision', () => {
  const QUERY = 'response_type=code&client_id=mcp_1&state=s%20t&sig=h'

  test('POSTs { accept, oauth_query } VERBATIM to /api/auth/oauth2/consent with JSON headers', async () => {
    const { impl, calls } = fetchWith(() => ({ status: 200, body: { redirect: true, url: 'https://claude.ai/api/mcp/auth_callback?code=c' } }))
    await expect(postConsentDecision({ accept: true, oauthQuery: QUERY }, { fetchImpl: impl })).resolves.toEqual({
      redirect: true,
      url: 'https://claude.ai/api/mcp/auth_callback?code=c',
    })
    expect(calls[0]?.url).toBe('/api/auth/oauth2/consent')
    expect(calls[0]?.init.method).toBe('POST')
    expect(calls[0]?.init.headers).toEqual({ 'content-type': 'application/json' })
    expect(calls[0]?.init.body).toBe(JSON.stringify({ accept: true, oauth_query: QUERY }))
  })

  test('deny sends accept:false and still follows the returned access_denied callback', async () => {
    const { impl, calls } = fetchWith(() => ({
      status: 200,
      body: { redirect: true, url: 'https://claude.ai/api/mcp/auth_callback?error=access_denied' },
    }))
    await expect(
      postConsentDecision({ accept: false, oauthQuery: QUERY }, { fetchImpl: impl }),
    ).resolves.toEqual({ redirect: true, url: 'https://claude.ai/api/mcp/auth_callback?error=access_denied' })
    expect(calls[0]?.init.body).toBe(JSON.stringify({ accept: false, oauth_query: QUERY }))
  })

  test('non-2xx bodies surface as ApiError with their code (401 keeps the auth cue)', async () => {
    const unauthorized = postConsentDecision(
      { accept: true, oauthQuery: QUERY },
      { fetchImpl: fetchWith(() => ({ status: 401, body: { error: 'unauthorized' } })).impl },
    )
    await expect(unauthorized).rejects.toMatchObject({ status: 401, code: 'unauthorized' })
    const invalid = postConsentDecision(
      { accept: true, oauthQuery: QUERY },
      { fetchImpl: fetchWith(() => ({ status: 200, body: { url: 'https://claude.ai/x' } })).impl },
    )
    await expect(invalid).rejects.toMatchObject({ code: 'invalid-response', status: 200 })
  })

  test('a network failure maps to the pinned network-error ApiError', async () => {
    const failing = (async (): Promise<Response> => {
      throw new TypeError('fetch failed')
    }) as typeof fetch
    await expect(postConsentDecision({ accept: true, oauthQuery: QUERY }, { fetchImpl: failing })).rejects.toMatchObject({
      status: 0,
      code: 'network-error',
    })
  })
})
