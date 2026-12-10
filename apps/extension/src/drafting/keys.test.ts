/**
 * The route-B key store's unit tests (task 2.3): round-trips against the
 * MemoryDriver (the stores convention), plus the pin that the key store is
 * a DEDICATED storage key — a key write never leaks into `settings`, the
 * store the backup builder's sibling loops read. The per-builder exclusion
 * proofs (backup / export / uninstall) live in keys-exclusion.test.ts.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  DRAFTING_STORAGE_KEYS,
  getDraftingKey,
  loadDraftingDisclosureSeen,
  loadDraftingKeys,
  markDraftingDisclosureSeen,
  removeDraftingKey,
  saveDraftingKey,
} from './keys'

const API_KEY = 'sk-ant-api03-test-key-not-a-real-key'

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('drafting key store', () => {
  test('saves, reads and removes one provider key', async () => {
    expect(await getDraftingKey('anthropic')).toBeUndefined()

    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const entry = await getDraftingKey('anthropic')
    expect(entry?.apiKey).toBe(API_KEY)
    expect(entry?.model).toBe('claude-sonnet-5-5')
    expect(entry?.addedAt).toBeTruthy()

    await removeDraftingKey('anthropic')
    expect(await getDraftingKey('anthropic')).toBeUndefined()
  })

  test('keeps the two providers separate and removing one leaves the other', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    await saveDraftingKey('google', { apiKey: 'goog-key', model: 'gemini-3.5-flash' })

    await removeDraftingKey('anthropic')
    expect(await getDraftingKey('anthropic')).toBeUndefined()
    expect((await getDraftingKey('google'))?.model).toBe('gemini-3.5-flash')

    const store = await loadDraftingKeys()
    expect(Object.keys(store).sort()).toEqual(['google'])
  })

  test('a replace upserts in place (one key per provider)', async () => {
    await saveDraftingKey('anthropic', { apiKey: 'old', model: 'claude-sonnet-5-5' })
    await saveDraftingKey('anthropic', { apiKey: 'new', model: 'claude-opus-5-5' })
    const entry = await getDraftingKey('anthropic')
    expect(entry?.apiKey).toBe('new')
    expect(entry?.model).toBe('claude-opus-5-5')
  })

  test('lives under the dedicated draftingKeys key, never inside settings', async () => {
    await saveDraftingKey('anthropic', { apiKey: API_KEY, model: 'claude-sonnet-5-5' })
    const dump = driver.dump()
    expect(dump[DRAFTING_STORAGE_KEYS.draftingKeys]).toBeDefined()
    // The settings store (which the sibling sync loops read) stays untouched.
    expect(dump['settings']).toBeUndefined()
  })
})

describe('own-AI disclosure marker', () => {
  test('is unseen until acknowledged, then stays seen', async () => {
    expect(await loadDraftingDisclosureSeen()).toBe(false)
    await markDraftingDisclosureSeen()
    expect(await loadDraftingDisclosureSeen()).toBe(true)
    await markDraftingDisclosureSeen()
    expect(await loadDraftingDisclosureSeen()).toBe(true)
  })

  test('lives under its own drafting-owned key (not DeviceSettings)', async () => {
    await markDraftingDisclosureSeen()
    expect(driver.dump()['settings']).toBeUndefined()
    expect(driver.dump()[DRAFTING_STORAGE_KEYS.draftingDisclosure]).toBeDefined()
  })
})
