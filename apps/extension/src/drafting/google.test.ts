/**
 * The Google provider's unit tests (task 2.2): a fake fetch pins the
 * Generative Language request shape (the v1beta generateContent URL, the key
 * in the x-goog-api-key HEADER — decision-log 013's browser-call check — and
 * the user/model role mapping), the candidates extraction, and the error
 * mapping (400/403 bad key, 429 quota, other → provider, fetch failure →
 * network) — and that no thrown error message ever contains the key.
 */

import { describe, expect, test } from 'vitest'
import type { DraftingTurn } from '@bwa/drafting'
import { DraftingApiError } from './errors'
import type { DraftingFetch } from './anthropic'
import { createGoogleProvider } from './google'

const API_KEY = 'goog-unit-test-key'
const TURNS: DraftingTurn[] = [
  { role: 'user', content: 'first request' },
  { role: 'assistant', content: 'the model said this' },
  { role: 'user', content: 'follow-up' },
]

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function fakeFetch(responses: Array<Response | { reject: Error }>): { fetch: DraftingFetch; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  let next = 0
  const fetch: DraftingFetch = async (url, init) => {
    calls.push({ url, init })
    const response = responses[next]
    next += 1
    if (response === undefined) throw new Error('fake fetch ran dry')
    if ('reject' in response) throw response.reject
    return response
  }
  return { fetch, calls }
}

function provider(fetch: DraftingFetch) {
  return createGoogleProvider({ getApiKey: async () => API_KEY, model: 'gemini-3.5-flash', fetch })
}

describe('createGoogleProvider — happy path', () => {
  test('POSTs generateContent with the x-goog-api-key header and user/model roles', async () => {
    const fake = fakeFetch([
      jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'alpha' }, { text: 'beta' }] } }] }),
    ])
    const reply = await provider(fake.fetch).send(TURNS)
    expect(reply).toBe('alphabeta')

    const call = fake.calls[0]!
    expect(call.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent')
    expect(call.init?.method).toBe('POST')
    const headers = new Headers(call.init?.headers)
    expect(headers.get('x-goog-api-key')).toBe(API_KEY)
    expect(headers.get('content-type')).toBe('application/json')

    const body = JSON.parse(String(call.init?.body)) as {
      contents: Array<{ role: string; parts: Array<{ text: string }> }>
    }
    expect(body.contents.map((entry) => entry.role)).toEqual(['user', 'model', 'user'])
    expect(body.contents.map((entry) => entry.parts[0]?.text)).toEqual(['first request', 'the model said this', 'follow-up'])
  })
})

describe('createGoogleProvider — error mapping (decision-log 013 provider)', () => {
  test('400 (API_KEY_INVALID shape) → bad_key, never the key in the message', async () => {
    const fake = fakeFetch([jsonResponse(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DraftingApiError)
    expect((error as DraftingApiError).kind).toBe('bad_key')
    expect((error as DraftingApiError).message).toContain('API key not valid')
    expect((error as DraftingApiError).message).not.toContain(API_KEY)
  })

  test('403 → bad_key', async () => {
    const fake = fakeFetch([jsonResponse(403, { error: { message: 'PERMISSION_DENIED' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('bad_key')
  })

  test('429 → quota', async () => {
    const fake = fakeFetch([jsonResponse(429, { error: { message: 'RESOURCE_EXHAUSTED' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('quota')
    expect((error as DraftingApiError).message).not.toContain(API_KEY)
  })

  test('other statuses → provider', async () => {
    const fake = fakeFetch([jsonResponse(500, { error: { message: 'internal error' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('provider')
  })

  test('a rejected fetch → network, and the key never appears', async () => {
    const fake = fakeFetch([{ reject: new TypeError('Failed to fetch') }])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('network')
    expect((error as DraftingApiError).message).not.toContain(API_KEY)
  })

  test('a reply without candidates extracts to empty text without throwing', async () => {
    const fake = fakeFetch([jsonResponse(200, { candidates: [] })])
    const reply = await provider(fake.fetch).send(TURNS)
    expect(reply).toBe('')
  })
})

describe('createGoogleProvider — usage exposure (add-guided-builder task 6.1)', () => {
  test('a realistic generateContent reply exposes usageMetadata counts out of band', async () => {
    const fake = fakeFetch([
      jsonResponse(200, {
        candidates: [{ content: { parts: [{ text: 'the reply' }] } }],
        usageMetadata: { promptTokenCount: 4211, candidatesTokenCount: 512, totalTokenCount: 4723 },
      }),
    ])
    const p = provider(fake.fetch)
    expect(p.model).toBe('gemini-3.5-flash')
    expect(p.lastUsage).toBeUndefined() // nothing before the first send
    const reply = await p.send(TURNS)
    expect(reply).toBe('the reply') // the send's return value is unchanged
    expect(p.lastUsage).toEqual({ inputTokens: 4211, outputTokens: 512 })
  })

  test('a reply without usageMetadata reports null counts — never a guess', async () => {
    const fake = fakeFetch([jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'x' }] } }] })])
    const p = provider(fake.fetch)
    await p.send(TURNS)
    expect(p.lastUsage).toEqual({ inputTokens: null, outputTokens: null })
  })

  test('a malformed usageMetadata (non-numeric counts) reports nulls', async () => {
    const fake = fakeFetch([jsonResponse(200, { candidates: [{ content: { parts: [{ text: 'x' }] } }], usageMetadata: { promptTokenCount: 'lots' } })])
    const p = provider(fake.fetch)
    await p.send(TURNS)
    expect(p.lastUsage).toEqual({ inputTokens: null, outputTokens: null })
  })
})
