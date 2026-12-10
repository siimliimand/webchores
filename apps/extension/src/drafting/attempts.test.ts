/**
 * The attempt/session stores' unit tests (the 4.2 half): the rolling-day
 * window semantics (24h prune on write and read), the combined session+day
 * gate, and the session store's create/get/update/cancel/list surface —
 * all against the MemoryDriver, plain Node.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { DAY_MS } from '@bwa/drafting'
import { MemoryDriver, setStorageDriver, getStorageDriver } from '../lib/storage'
import { ATTEMPT_STORAGE_KEYS, type DraftingSessionState } from './attempts'
import {
  attemptsRemaining,
  canAttempt,
  draftingSessionStore,
  loadAttemptTimestamps,
  recordAttempt,
} from './attempts'

const NOW = 1_800_000_000_000

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

function session(overrides: Partial<DraftingSessionState> = {}): DraftingSessionState {
  return {
    workflowId: 'wf_1',
    provider: 'manual',
    turns: [{ role: 'user', content: 'turn one' }],
    startedAt: new Date(NOW).toISOString(),
    sessionAttempts: 0,
    status: 'active',
    pendingTurn: null,
    pendingQuestions: null,
    ...overrides,
  }
}

async function seedTimestamps(workflowId: string, timestamps: number[]): Promise<void> {
  const map: Record<string, number[]> = { [workflowId]: timestamps }
  await getStorageDriver().set(ATTEMPT_STORAGE_KEYS.draftingAttempts, map)
}

describe('rolling-day attempt timestamps', () => {
  test('records an attempt and prunes timestamps older than 24h on the same write', async () => {
    const stale = NOW - DAY_MS - 1
    const fresh = NOW - 60_000
    await seedTimestamps('wf_1', [stale, fresh])

    await recordAttempt('wf_1', NOW)

    const timestamps = await loadAttemptTimestamps('wf_1', NOW)
    expect(timestamps).toEqual([fresh, NOW])
  })

  test('reading prunes without writing (the window is strictly > now-24h)', async () => {
    await seedTimestamps('wf_1', [NOW - DAY_MS - 1, NOW - DAY_MS])
    // Both boundary values fall outside the core's strict `> now - DAY_MS` window.
    expect(await loadAttemptTimestamps('wf_1', NOW)).toEqual([])
    await seedTimestamps('wf_1', [NOW - DAY_MS + 1])
    expect(await loadAttemptTimestamps('wf_1', NOW)).toEqual([NOW - DAY_MS + 1])
  })

  test('workflows keep separate windows', async () => {
    await seedTimestamps('wf_1', [NOW - 1000])
    await recordAttempt('wf_2', NOW)
    expect(await loadAttemptTimestamps('wf_1', NOW)).toHaveLength(1)
    expect(await loadAttemptTimestamps('wf_2', NOW)).toHaveLength(1)
  })
})

describe('canAttempt — the combined gate', () => {
  test('a fresh workflow passes', async () => {
    await expect(canAttempt('wf_1', 0, NOW)).resolves.toBe(true)
  })

  test('the session budget (3) stops attempts independently of the day window', async () => {
    await expect(canAttempt('wf_1', 3, NOW)).resolves.toBe(false)
    await expect(canAttempt('wf_1', 2, NOW)).resolves.toBe(true)
  })

  test('the day budget (10) stops attempts even for a fresh session', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => NOW - (i + 1) * 1000)
    await seedTimestamps('wf_1', ten)
    await expect(canAttempt('wf_1', 0, NOW)).resolves.toBe(false)
  })

  test('day attempts older than 24h no longer count (rolling window)', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => NOW - DAY_MS - (i + 1) * 1000)
    await seedTimestamps('wf_1', ten)
    await expect(canAttempt('wf_1', 0, NOW)).resolves.toBe(true)
  })
})

describe('attemptsRemaining', () => {
  test('counts the persisted session counter and the rolling day', async () => {
    await seedTimestamps('wf_1', [NOW - 1000, NOW - 2000, NOW - 2000])
    const remaining = await attemptsRemaining('wf_1', 1, NOW)
    expect(remaining).toEqual({ session: 2, day: 7 })
  })

  test('never goes negative', async () => {
    const twelve = Array.from({ length: 12 }, (_, i) => NOW - (i + 1) * 1000)
    await seedTimestamps('wf_1', twelve)
    const remaining = await attemptsRemaining('wf_1', 4, NOW)
    expect(remaining).toEqual({ session: 0, day: 0 })
  })
})

describe('draftingSessionStore', () => {
  test('create + get round-trips', async () => {
    await draftingSessionStore.create(session())
    const loaded = await draftingSessionStore.get('wf_1')
    expect(loaded?.provider).toBe('manual')
    expect(loaded?.turns).toHaveLength(1)
    // JSON storage semantics: a second create REPLACES (one session per lineage).
    await draftingSessionStore.create(session({ sessionAttempts: 2 }))
    expect((await draftingSessionStore.get('wf_1'))?.sessionAttempts).toBe(2)
  })

  test('get of an unknown workflow is undefined', async () => {
    await expect(draftingSessionStore.get('nope')).resolves.toBeUndefined()
  })

  test('update mutates inside the lock; next: null drops the session', async () => {
    await draftingSessionStore.create(session())
    const bumped = await draftingSessionStore.update('wf_1', async (current) => {
      const next = { ...current!, sessionAttempts: current!.sessionAttempts + 1 }
      return { next, result: next.sessionAttempts }
    })
    expect(bumped).toBe(1)
    expect((await draftingSessionStore.get('wf_1'))?.sessionAttempts).toBe(1)

    await draftingSessionStore.update('wf_1', async () => ({ next: null, result: 'dropped' }))
    await expect(draftingSessionStore.get('wf_1')).resolves.toBeUndefined()
  })

  test('update on an absent session passes undefined (create-or-update)', async () => {
    const saw = await draftingSessionStore.update('wf_missing', async (current) => ({ next: current ?? null, result: current === undefined }))
    expect(saw).toBe(true)
  })

  test('cancel drops the session but keeps the day-limit timestamps', async () => {
    await draftingSessionStore.create(session())
    await recordAttempt('wf_1', NOW)
    await draftingSessionStore.cancel('wf_1')
    await expect(draftingSessionStore.get('wf_1')).resolves.toBeUndefined()
    // Cancelling must not dodge the day cap.
    await expect(loadAttemptTimestamps('wf_1', NOW)).resolves.toHaveLength(1)
  })

  test('cancel of an absent session is a no-op', async () => {
    await expect(draftingSessionStore.cancel('nope')).resolves.toBeUndefined()
  })

  test('list returns every stored session', async () => {
    await draftingSessionStore.create(session({ workflowId: 'wf_1' }))
    await draftingSessionStore.create(session({ workflowId: 'wf_2' }))
    const all = await draftingSessionStore.list()
    expect(all.map((entry) => entry.workflowId).sort()).toEqual(['wf_1', 'wf_2'])
  })
})
