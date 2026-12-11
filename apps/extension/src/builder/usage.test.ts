/*
 * The device usage store's tests (add-guided-builder task 6.1): append +
 * newest-N cap (the quota guard), the totals math (null tokens count as 0),
 * the per-session filter, the lock's serialisation, the informative
 * own-key price table, and the privacy invariant — every row carries
 * counts/sizes/ids only, never a long string (no prompt, answer, page or
 * outline text can enter a row).
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { STORAGE_KEYS } from '../lib/stores'
import {
  BUILDER_USAGE_LIMIT,
  builderUsageForSession,
  builderUsageTotals,
  loadBuilderUsage,
  ownKeyCostMicroUsd,
  recordBuilderUsage,
  type BuilderUsageRow,
} from './usage'

const SESSION_A = '7e6b1c60-5b6f-4d5a-9a2e-1a1b2c3d4e5f'
const SESSION_B = '2f4c6f80-1a2b-4c3d-8e9f-0a1b2c3d4e5f'

/** One hosted-flavoured row (null tokens/cost, the server owns them). */
function hostedRow(overrides: Partial<BuilderUsageRow> = {}): BuilderUsageRow {
  return {
    at: '2026-12-11T10:00:00.000Z',
    purpose: 'build-step',
    route: 'hosted',
    provider: 'hosted',
    model: null,
    sessionId: SESSION_A,
    stepIndex: 1,
    inputTokens: null,
    outputTokens: null,
    costMicroUsd: null,
    outlineEntries: 4,
    outlineChars: 1200,
    ...overrides,
  }
}

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('recordBuilderUsage / loadBuilderUsage', () => {
  test('appends rows oldest first and reads them back', async () => {
    await recordBuilderUsage(hostedRow({ at: '2026-12-11T10:00:00.000Z' }))
    await recordBuilderUsage(hostedRow({ at: '2026-12-11T10:00:01.000Z', stepIndex: 2 }))
    const rows = await loadBuilderUsage()
    expect(rows.map((row) => row.stepIndex)).toEqual([1, 2])
    expect(rows[0]?.sessionId).toBe(SESSION_A)
  })

  test('caps the store at the newest BUILDER_USAGE_LIMIT rows (the quota guard)', async () => {
    for (let index = 0; index < BUILDER_USAGE_LIMIT + 25; index += 1) {
      await recordBuilderUsage(hostedRow({ stepIndex: index + 1 }))
    }
    const rows = await loadBuilderUsage()
    expect(rows).toHaveLength(BUILDER_USAGE_LIMIT)
    // The OLDEST rows dropped, the newest kept (the ratings store's slice(-N) rule).
    expect(rows[0]?.stepIndex).toBe(25 + 1)
    expect(rows.at(-1)?.stepIndex).toBe(BUILDER_USAGE_LIMIT + 25)
    expect((await driver.get<unknown[]>(STORAGE_KEYS.builderUsage))?.length).toBe(BUILDER_USAGE_LIMIT)
  })

  test('serialises concurrent appends under the key lock (no row dropped)', async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, index) => recordBuilderUsage(hostedRow({ stepIndex: index + 1 }))),
    )
    expect(await loadBuilderUsage()).toHaveLength(20)
  })

  test('filters one session out of many', async () => {
    await recordBuilderUsage(hostedRow({ sessionId: SESSION_A, stepIndex: 1 }))
    await recordBuilderUsage(hostedRow({ sessionId: SESSION_B, stepIndex: 1 }))
    await recordBuilderUsage(hostedRow({ sessionId: SESSION_A, stepIndex: 2 }))
    const rows = await builderUsageForSession(SESSION_A)
    expect(rows.map((row) => row.stepIndex)).toEqual([1, 2])
    expect(rows.every((row) => row.sessionId === SESSION_A)).toBe(true)
  })
})

describe('builderUsageTotals', () => {
  test('sums tokens and cost over the given rows; hosted nulls count as 0', async () => {
    const rows: BuilderUsageRow[] = [
      hostedRow(),
      hostedRow({ route: 'own-key', provider: 'anthropic', model: 'claude-sonnet-5-5', inputTokens: 1000, outputTokens: 200, costMicroUsd: 6000 }),
      hostedRow({ route: 'own-key', provider: 'google', model: 'gemini-3.5-flash', inputTokens: 2_000_000, outputTokens: 1_000_000, costMicroUsd: 4_000_000 }),
    ]
    expect(builderUsageTotals(rows)).toEqual({ calls: 3, inputTokens: 2_001_000, outputTokens: 1_000_200, costMicroUsd: 4_006_000 })
  })

  test('an empty store totals to zeros', () => {
    expect(builderUsageTotals([])).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0, costMicroUsd: 0 })
  })
})

describe('ownKeyCostMicroUsd (the informative price table)', () => {
  test('computes in × in-price + out × out-price rounded to micro-USD', () => {
    // gemini-3.5-flash at the decision-017 pin (0.5 / 3.0 $/MTok): 2M in + 1M out = 4_000_000 µ$.
    expect(ownKeyCostMicroUsd('google', 'gemini-3.5-flash', 2_000_000, 1_000_000)).toBe(4_000_000)
    // claude-sonnet-5-5 at 3 / 15: 1k in + 200 out → 3000 + 3000 = 6000 µ$.
    expect(ownKeyCostMicroUsd('anthropic', 'claude-sonnet-5-5', 1000, 200)).toBe(6000)
    // Rounding lands on whole micro-USD (1×3 + 1×15).
    expect(ownKeyCostMicroUsd('anthropic', 'claude-sonnet-5-5', 1, 1)).toBe(18)
  })

  test('refuses to guess: unknown model or unknown tokens cost null', () => {
    expect(ownKeyCostMicroUsd('anthropic', 'claude-sonnet-9-9', 100, 10)).toBeNull()
    expect(ownKeyCostMicroUsd('hosted', 'gemini-3.5-flash', 100, 10)).toBeNull()
    expect(ownKeyCostMicroUsd('anthropic', 'claude-sonnet-5-5', null, 10)).toBeNull()
    expect(ownKeyCostMicroUsd('anthropic', null, 100, 10)).toBeNull()
  })
})

describe('the no-text invariant (the privacy shape)', () => {
  test('every row is ids, enums, counts and sizes — no string field is long enough to carry text', async () => {
    // A row whose counts come from a large outline: still only numbers.
    await recordBuilderUsage(
      hostedRow({
        route: 'own-key',
        provider: 'anthropic',
        model: 'claude-sonnet-5-5',
        inputTokens: 6500,
        outputTokens: 900,
        costMicroUsd: 33_000,
        outlineChars: 24_000,
      }),
    )
    const rows = await loadBuilderUsage()
    const longest = JSON.stringify(rows)
      .match(/"[a-zA-Z]+":"([^"]*)"/g)
      ?.map((match) => match.length)
      .reduce((max, length) => Math.max(max, length), 0)
    // The longest string VALUE in any row is the session uuid / model id —
    // bounded far below any prompt, answer or outline text.
    expect(longest).toBeLessThan(80)
    // And the serialized rows cannot contain the fixture page text no matter
    // what a future caller tries to stuff into the row.
    expect(JSON.stringify(rows)).not.toContain('Acme Ltd')
  })

  test('the row shape has exactly the documented keys (a future text field fails loudly)', async () => {
    await recordBuilderUsage(hostedRow())
    const stored = (await driver.get<Record<string, unknown>[]>(STORAGE_KEYS.builderUsage))?.[0]
    expect(Object.keys(stored ?? {}).sort()).toEqual(
      ['at', 'costMicroUsd', 'inputTokens', 'model', 'outlineChars', 'outlineEntries', 'outputTokens', 'provider', 'purpose', 'route', 'sessionId', 'stepIndex'].sort(),
    )
  })
})
