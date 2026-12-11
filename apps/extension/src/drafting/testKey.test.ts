/*
 * The key-test seam's tests (add-guided-builder task 4.4's test button):
 * no stored key → the honest refusal without any network call; the ok path
 * over a scripted fetch (a MINIMAL 1-token request); a rejected key maps to
 * the honest error — and the key NEVER reaches the reply (it travels in a
 * request header only, pinned here by the body/url assertions).
 */

import { describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { getDraftingKey, saveDraftingKey, type DraftingKeyEntry } from './keys'
import { testDraftingKey, TEST_KEY_TIMEOUT_MS } from './testKey'

const KEY: DraftingKeyEntry = { apiKey: 'sk-ant-secret-value', model: 'claude-sonnet-5-5', addedAt: '2026-12-11T00:00:00.000Z' }

function fetchJson(status: number, body: unknown, calls: string[]): NonNullable<Parameters<typeof testDraftingKey>[2]>['fetch'] {
  return async (input, init) => {
    calls.push(`${String(input)} ${init?.method ?? 'GET'} ${typeof init?.body === 'string' ? init.body : ''}`)
    return new Response(JSON.stringify(body), { status })
  }
}

describe('testDraftingKey (the drafting-test-key handler seam)', () => {
  test('no stored key → the honest refusal, and NO network call', async () => {
    setStorageDriver(new MemoryDriver())
    const calls: string[] = []
    const result = await testDraftingKey('anthropic', 'claude-sonnet-5-5', { loadKey: getDraftingKey, fetch: fetchJson(200, {}, calls) })
    expect(result).toEqual({ ok: false, error: 'No anthropic API key is stored — add one in the drafting settings first.' })
    expect(calls).toHaveLength(0)
  })

  test('the ok path probes with a MINIMAL 1-token request and echoes the model', async () => {
    setStorageDriver(new MemoryDriver())
    await saveDraftingKey('anthropic', { apiKey: KEY.apiKey, model: KEY.model })
    const calls: string[] = []
    const result = await testDraftingKey('anthropic', 'claude-sonnet-5-5', {
      loadKey: getDraftingKey,
      fetch: fetchJson(200, { content: [{ type: 'text', text: 'ok' }], usage: {} }, calls),
    })
    expect(result).toEqual({ ok: true, model: 'claude-sonnet-5-5' })
    expect(calls).toHaveLength(1)
    const call = calls[0] ?? ''
    expect(call).toContain('/v1/messages')
    // MINIMAL: one user turn, max_tokens 1.
    expect(call).toContain('"max_tokens":1')
    expect(call).toContain('"messages":[{')
    expect(call).toContain('"role":"user"')
    // PRIVACY: the key rides the x-api-key HEADER only — never the URL, never the body.
    expect(call.startsWith('https://api.anthropic.com/v1/messages ')).toBe(true)
    expect(call).not.toContain(KEY.apiKey)
  })

  test('the Google ok path probes generateContent with the key in the header only', async () => {
    setStorageDriver(new MemoryDriver())
    await saveDraftingKey('google', { apiKey: 'gk-secret-value', model: 'gemini-3.5-flash' })
    const calls: string[] = []
    const result = await testDraftingKey('google', 'gemini-3.5-flash', {
      loadKey: getDraftingKey,
      fetch: fetchJson(200, { candidates: [] }, calls),
    })
    expect(result).toEqual({ ok: true, model: 'gemini-3.5-flash' })
    const call = calls[0] ?? ''
    expect(call).toContain(':generateContent')
    expect(call).not.toContain('gk-secret-value')
  })

  test('a rejected key answers the mapped honest error — the key never appears in the reply', async () => {
    setStorageDriver(new MemoryDriver())
    await saveDraftingKey('anthropic', { apiKey: KEY.apiKey, model: KEY.model })
    const calls: string[] = []
    const result = await testDraftingKey('anthropic', 'claude-sonnet-5-5', {
      loadKey: getDraftingKey,
      fetch: fetchJson(401, { error: { message: 'invalid x-api-key' } }, calls),
    })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error).toContain('401')
      expect(result.error).toContain('invalid x-api-key')
      // THE KEY IS NEVER IN THE REPLY.
      expect(result.error).not.toContain(KEY.apiKey)
    }
  })

  test('the probe deadline is the 15-second contract', () => {
    expect(TEST_KEY_TIMEOUT_MS).toBe(15_000)
  })
})
