/**
 * The provider-origin permission seam's unit tests (task 2.3, design.md
 * decision 5): the origin is REQUESTED on key-add and RELEASED on key-remove
 * with exactly the one match pattern per provider. The fake port records the
 * calls — the same hand-rolled seam convention as the recorder session's
 * permissions fake (recorder/session.test.ts), never a real `chrome.*` call.
 */

import { describe, expect, test } from 'vitest'
import { PROVIDER_ORIGINS } from './keys'
import { containsProviderOrigin, releaseProviderOrigin, requestProviderOrigin, type PermissionsPort } from './permissions'

function fakePort(granted: boolean): { port: PermissionsPort; requested: string[][]; removed: string[][]; contained: string[][] } {
  const requested: string[][] = []
  const removed: string[][] = []
  const contained: string[][] = []
  return {
    requested,
    removed,
    contained,
    port: {
      request: async (origins) => {
        requested.push(origins)
        return granted
      },
      remove: async (origins) => {
        removed.push(origins)
        return granted
      },
      contains: async (origins) => {
        contained.push(origins)
        return granted
      },
    },
  }
}

describe('requestProviderOrigin (add-key half)', () => {
  test('requests exactly the provider origin pattern', async () => {
    const fake = fakePort(true)
    await expect(requestProviderOrigin('anthropic', fake.port)).resolves.toBe(true)
    expect(fake.requested).toEqual([['https://api.anthropic.com/*']])
    expect(fake.removed).toEqual([])
  })

  test("google origin matches decision-log 013's API origin", async () => {
    const fake = fakePort(true)
    await expect(requestProviderOrigin('google', fake.port)).resolves.toBe(true)
    expect(fake.requested).toEqual([['https://generativelanguage.googleapis.com/*']])
  })

  test('a refused grant resolves false (the panel shows the honest state)', async () => {
    const fake = fakePort(false)
    await expect(requestProviderOrigin('anthropic', fake.port)).resolves.toBe(false)
  })

  test('PROVIDER_ORIGINS are chrome.permissions match patterns (scheme + host + path)', () => {
    for (const origin of Object.values(PROVIDER_ORIGINS)) {
      expect(origin).toMatch(/^https:\/\/[a-z0-9.]+\/\*$/)
    }
  })
})

describe('releaseProviderOrigin (remove-key half)', () => {
  test('releases exactly the provider origin pattern', async () => {
    const fake = fakePort(true)
    await expect(releaseProviderOrigin('google', fake.port)).resolves.toBe(true)
    expect(fake.removed).toEqual([['https://generativelanguage.googleapis.com/*']])
    expect(fake.requested).toEqual([])
  })

  test('a failed release resolves false without throwing', async () => {
    const fake = fakePort(false)
    await expect(releaseProviderOrigin('anthropic', fake.port)).resolves.toBe(false)
  })
})

describe('containsProviderOrigin (the background verify-only guard)', () => {
  test('checks exactly the provider origin pattern WITHOUT requesting (no prompt from the worker)', async () => {
    const fake = fakePort(true)
    await expect(containsProviderOrigin('anthropic', fake.port)).resolves.toBe(true)
    expect(fake.contained).toEqual([['https://api.anthropic.com/*']])
    expect(fake.requested).toEqual([]) // never a request — the gesture lives in the panel
    expect(fake.removed).toEqual([])
  })

  test('an ungranted origin resolves false (the reply reports originGranted honestly)', async () => {
    const fake = fakePort(false)
    await expect(containsProviderOrigin('google', fake.port)).resolves.toBe(false)
  })
})
