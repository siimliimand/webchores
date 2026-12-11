/**
 * The Anthropic provider's unit tests (task 2.2): a fake fetch pins the
 * request shape (URL, the browser-call opt-in header, the key in the
 * x-api-key HEADER only, model/max_tokens/messages body), the reply-text
 * extraction and every error mapping (401 bad_key, 429 quota, 400
 * bad_request, other → provider, fetch failure → network) — and that no
 * thrown error message ever contains the key.
 */

import { describe, expect, test } from 'vitest'
import type { DraftingTurn } from '@bwa/drafting'
import { createAnthropicProvider, type DraftingFetch } from './anthropic'
import { DraftingApiError } from './errors'

const API_KEY = 'sk-ant-api03-unit-test-key'
const TURNS: DraftingTurn[] = [
  { role: 'user', content: 'first request' },
  { role: 'assistant', content: 'a question' },
  { role: 'user', content: 'an answer' },
]

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** A fake fetch that records the call and answers with the first scripted response. */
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
  return createAnthropicProvider({ getApiKey: async () => API_KEY, model: 'claude-sonnet-5-5', fetch })
}

describe('createAnthropicProvider — happy path', () => {
  test('POSTs the Messages API with the opt-in header and the whole turn list', async () => {
    const fake = fakeFetch([
      jsonResponse(200, { content: [{ type: 'text', text: 'hello' }, { type: 'text', text: ' world' }] }),
    ])
    const reply = await provider(fake.fetch).send(TURNS)

    expect(reply).toBe('hello world')
    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]!
    expect(call.url).toBe('https://api.anthropic.com/v1/messages')
    expect(call.init?.method).toBe('POST')

    const headers = new Headers(call.init?.headers)
    expect(headers.get('x-api-key')).toBe(API_KEY)
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
    expect(headers.get('anthropic-dangerous-direct-browser-access')).toBe('true')
    expect(headers.get('content-type')).toBe('application/json')

    const body = JSON.parse(String(call.init?.body)) as {
      model: string
      max_tokens: number
      messages: Array<{ role: string; content: string }>
    }
    expect(body.model).toBe('claude-sonnet-5-5')
    expect(body.max_tokens).toBe(8192)
    expect(body.messages).toEqual(TURNS)
  })
})

describe('createAnthropicProvider — error mapping', () => {
  test('401 → bad_key, with the provider message and never the key', async () => {
    const fake = fakeFetch([jsonResponse(401, { error: { type: 'authentication_error', message: 'invalid x-api-key' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(DraftingApiError)
    expect((error as DraftingApiError).kind).toBe('bad_key')
    expect((error as DraftingApiError).message).toContain('invalid x-api-key')
    expect((error as DraftingApiError).message).not.toContain(API_KEY)
  })

  test('429 → quota', async () => {
    const fake = fakeFetch([jsonResponse(429, { error: { message: 'rate_limit_error' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('quota')
    expect((error as DraftingApiError).message).not.toContain(API_KEY)
  })

  test('400 → bad_request carrying the provider message', async () => {
    const fake = fakeFetch([jsonResponse(400, { error: { message: 'max_tokens is too large' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('bad_request')
    expect((error as DraftingApiError).message).toContain('max_tokens is too large')
  })

  test('other statuses → provider', async () => {
    const fake = fakeFetch([jsonResponse(500, { error: { message: 'overloaded' } })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('provider')
    expect((error as DraftingApiError).message).toContain('500')
  })

  test('a rejected fetch (TypeError-shaped offline failure) → network', async () => {
    const fake = fakeFetch([{ reject: new TypeError('Failed to fetch') }])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('network')
    expect((error as DraftingApiError).message).toContain('Failed to fetch')
  })

  test('a non-JSON error body still maps and never leaks the key', async () => {
    const fake = fakeFetch([new Response('<html>gateway timeout</html>', { status: 504 })])
    const error = await provider(fake.fetch).send(TURNS).catch((e: unknown) => e)
    expect((error as DraftingApiError).kind).toBe('provider')
    expect((error as DraftingApiError).message).not.toContain(API_KEY)
  })
})

describe('createAnthropicProvider — usage exposure (add-guided-builder task 6.1)', () => {
  test('a realistic Messages reply exposes usage.input_tokens/output_tokens out of band', async () => {
    const fake = fakeFetch([
      jsonResponse(200, {
        id: 'msg_01ABC',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'the reply' }],
        model: 'claude-sonnet-5-5',
        usage: { input_tokens: 6521, output_tokens: 1024 },
      }),
    ])
    const p = provider(fake.fetch)
    expect(p.model).toBe('claude-sonnet-5-5')
    expect(p.lastUsage).toBeUndefined() // nothing before the first send
    const reply = await p.send(TURNS)
    expect(reply).toBe('the reply') // the send's return value is unchanged
    expect(p.lastUsage).toEqual({ inputTokens: 6521, outputTokens: 1024 })
  })

  test('a reply without a usage block reports null counts — never a guess', async () => {
    const fake = fakeFetch([jsonResponse(200, { content: [{ type: 'text', text: 'x' }] })])
    const p = provider(fake.fetch)
    await p.send(TURNS)
    expect(p.lastUsage).toEqual({ inputTokens: null, outputTokens: null })
  })

  test('a malformed usage block (non-numeric counts) reports nulls; the next send overwrites', async () => {
    const fake = fakeFetch([
      jsonResponse(200, { content: [{ type: 'text', text: 'a' }], usage: { input_tokens: 'many', output_tokens: null } }),
      jsonResponse(200, { content: [{ type: 'text', text: 'b' }], usage: { input_tokens: 7, output_tokens: 9 } }),
    ])
    const p = provider(fake.fetch)
    await p.send(TURNS)
    expect(p.lastUsage).toEqual({ inputTokens: null, outputTokens: null })
    await p.send(TURNS)
    expect(p.lastUsage).toEqual({ inputTokens: 7, outputTokens: 9 })
  })
})
