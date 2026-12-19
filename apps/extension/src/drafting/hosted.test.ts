import { describe, expect, test } from 'vitest'
import type { DraftingTurn } from '@bwa/drafting'
import { createHostedProvider, defaultHostedProvider, type HostedFetch } from './hosted'
import { DraftingApiError } from './errors'
import { MemoryDriver, setStorageDriver } from '../lib/storage'

/**
 * The hosted route-A provider (add-hosted-ai-drafting tasks 3.1/3.2): the
 * pinned relay request (device bearer, the exact body: workflowClientId +
 * purpose + sessionId + turns), the answer's text extraction, and every
 * refusal mapping — 402 → plan_required, 429 → ai_cap (scope + resetsAt
 * carried), 503 route-off → provider, 502 → the vendor's mapped kind, fetch
 * failure → network. The unpaired guard refuses BEFORE any request (spec:
 * the route sends only for a paired, entitled account).
 */

const TURNS: readonly DraftingTurn[] = [
  { role: 'user', content: 'Draft a workflow from this masked recording: {{v1}}.' },
  { role: 'assistant', content: 'earlier answer' },
]

/** The error a rejecting `provider.send` raised, narrowed to the real contract (never a string). */
async function draftingError(send: Promise<string>): Promise<DraftingApiError> {
  const outcome = await send.catch((error: unknown) => error)
  if (!(outcome instanceof DraftingApiError)) {
    throw new Error(`expected a DraftingApiError, got ${typeof outcome === 'string' ? 'a successful answer' : String(outcome)}`)
  }
  return outcome
}

function deps(overrides: Partial<Parameters<typeof createHostedProvider>[0]> = {}) {
  return {
    getToken: async () => 'device-token',
    backendUrl: 'https://backend.example.invalid/',
    workflowClientId: 'wf-1',
    sessionId: '7e6b1c60-5b6f-4d5a-9a2e-1a1b2c3d4e5f',
    purpose: 'draft' as const,
    ...overrides,
  }
}

function fetchJson(status: number, body: unknown, calls: string[] = []): HostedFetch {
  return async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${input} ${String(init?.body)} ${String(init?.headers ? (init.headers as Record<string, unknown>).authorization : '')}`)
    return new Response(JSON.stringify(body), { status })
  }
}

describe('hosted drafting provider', () => {
  test('sends the pinned relay request: device bearer, stripped base, exact body', async () => {
    const calls: string[] = []
    const provider = createHostedProvider(deps({ fetch: fetchJson(200, { text: 'ANSWER' }, calls) }))
    const answer = await provider.send(TURNS)
    expect(answer).toBe('ANSWER')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('https://backend.example.invalid/api/v1/drafting/turn')
    expect(calls[0]).toContain('Bearer device-token')
    expect(calls[0]).toContain('"workflowClientId":"wf-1"')
    expect(calls[0]).toContain('"purpose":"draft"')
    expect(calls[0]).toContain('"sessionId":"7e6b1c60-5b6f-4d5a-9a2e-1a1b2c3d4e5f"')
    expect(calls[0]).toContain('"content":"Draft a workflow from this masked recording: {{v1}}."')
    // The key never rides a URL — the bearer header is the only credential.
    expect(calls[0]).not.toContain('token=')
  })

  test('refuses BEFORE any request when no device token is stored, without a word about a plan', async () => {
    const calls: string[] = []
    const provider = createHostedProvider(deps({ getToken: async () => null, fetch: fetchJson(200, { text: 'x' }, calls) }))
    await expect(provider.send(TURNS)).rejects.toMatchObject({ kind: 'not_connected', message: expect.not.stringMatching(/plan|Solo/i) })
    expect(calls).toHaveLength(0)
  })

  test('maps 402 plan-required to plan_required', async () => {
    const provider = createHostedProvider(
      deps({ fetch: fetchJson(402, { error: 'plan-required', entitlement: 'hostedAi', message: 'needs Solo' }) }),
    )
    await expect(provider.send(TURNS)).rejects.toMatchObject({ kind: 'plan_required' })
  })

  test('maps 429 ai-cap to ai_cap carrying the scope and reset instant', async () => {
    const provider = createHostedProvider(
      deps({ fetch: fetchJson(429, { error: 'ai-cap', scope: 'workflow', resetsAt: '2026-12-11T08:00:00.000Z' }) }),
    )
    const error = await draftingError(provider.send(TURNS))
    expect(error.kind).toBe('ai_cap')
    expect(error.capScope).toBe('workflow')
    expect(error.resetsAt).toBe('2026-12-11T08:00:00.000Z')
    expect(error.message).toContain('daily')
  })

  test('maps a monthly cap answer to the month scope copy', async () => {
    const provider = createHostedProvider(
      deps({ fetch: fetchJson(429, { error: 'ai-cap', scope: 'month', resetsAt: '2027-01-01T00:00:00.000Z' }) }),
    )
    const error = await draftingError(provider.send(TURNS))
    expect(error.kind).toBe('ai_cap')
    expect(error.capScope).toBe('month')
    expect(error.message).toContain('monthly')
  })

  test('maps 503 hosted-ai-off to provider with the honest switched-off text', async () => {
    const provider = createHostedProvider(deps({ fetch: fetchJson(503, { error: 'hosted-ai-off' }) }))
    const error = await draftingError(provider.send(TURNS))
    expect(error.kind).toBe('provider')
    expect(error.message).toContain('switched off')
  })

  test('maps 502 ai-vendor answers to the vendor kind and message', async () => {
    const quota = createHostedProvider(deps({ fetch: fetchJson(502, { error: 'ai-vendor', kind: 'quota', message: 'vendor quota' }) }))
    await expect(quota.send(TURNS)).rejects.toMatchObject({ kind: 'quota', message: 'vendor quota' })
    const network = createHostedProvider(deps({ fetch: fetchJson(502, { error: 'ai-vendor', kind: 'network', message: 'vendor down' }) }))
    await expect(network.send(TURNS)).rejects.toMatchObject({ kind: 'network' })
  })

  test('maps the guided session turn cap (429 scope session) to its own message', async () => {
    const provider = createHostedProvider(deps({ fetch: fetchJson(429, { error: 'ai-cap', scope: 'session', resetsAt: '2026-12-14T00:00:00.000Z' }) }))
    const error = await draftingError(provider.send(TURNS))
    expect(error.kind).toBe('ai_cap')
    expect(error.message).toContain('session used all its AI turns')
    expect(error.capScope).toBeUndefined()
  })

  test('a proxy HTML error page (Cloudflare on 5xx) never reaches the user as markup', async () => {
    const html: HostedFetch = async () => new Response('<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie"> <![endif]-->', { status: 502 })
    const error = await draftingError(createHostedProvider(deps({ fetch: html })).send(TURNS))
    expect(error.kind).toBe('provider')
    expect(error.message).not.toContain('<')
    expect(error.message).toContain('502')
  })

  test('maps a fetch failure to network', async () => {
    const offline: HostedFetch = async () => {
      throw new TypeError('fetch failed')
    }
    const provider = createHostedProvider(deps({ fetch: offline }))
    await expect(provider.send(TURNS)).rejects.toMatchObject({ kind: 'network' })
  })

  test('refuses a reply without an answer field (provider kind)', async () => {
    const provider = createHostedProvider(deps({ fetch: fetchJson(200, { nope: true }) }))
    await expect(provider.send(TURNS)).rejects.toMatchObject({ kind: 'provider' })
  })

  test('defaultHostedProvider binds the pairing and backend origin from settings', async () => {
    setStorageDriver(new MemoryDriver())
    const provider = await defaultHostedProvider({ workflowId: 'wf-9', sessionId: 'abc', purpose: 'draft' })
    // An unconnected MemoryDriver answers settings {} → getToken refuses without a fetch.
    await expect(provider.send(TURNS)).rejects.toMatchObject({ kind: 'not_connected' })
  })

  test('the outline SIZE rides the body when provided and is omitted when absent (task 6.1)', async () => {
    const calls: string[] = []
    const withOutline = createHostedProvider(deps({ outline: { entries: 42, chars: 23800 }, fetch: fetchJson(200, { text: 'x' }, calls) }))
    await withOutline.send(TURNS)
    expect(calls[0]).toContain('"outlineEntries":42')
    expect(calls[0]).toContain('"outlineChars":23800')
    // Counts only — never the entries themselves.
    expect(calls[0]).not.toContain('"nearby"')
    const without = createHostedProvider(deps({ fetch: fetchJson(200, { text: 'x' }, calls) }))
    await without.send(TURNS)
    expect(calls[1]).not.toContain('outlineEntries')
    expect(calls[1]).not.toContain('outlineChars')
  })

  test('the relay 429 trial-capacity body maps to trial_capacity with its reset instant (add-guided-builder decision 9)', async () => {
    const provider = createHostedProvider(deps({ fetch: fetchJson(429, { error: 'trial-capacity', resetsAt: '2026-12-12T00:00:00.000Z' }) }))
    const error = await draftingError(provider.send(TURNS))
    expect(error.kind).toBe('trial_capacity')
    expect(error.resetsAt).toBe('2026-12-12T00:00:00.000Z')
    // The trial cap has no ai-cap scope on the error — the builder maps the kind to 'trial'.
    expect(error.capScope).toBeUndefined()
    expect(error.message).not.toContain('device-token')
  })
})
