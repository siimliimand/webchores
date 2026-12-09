/**
 * Pagination state-machine tests: the "Load older" keyset flow.
 */

import { describe, expect, test } from 'vitest'
import type { RunWithLogs } from './api'
import { initialRunsPage, pageLoaded } from './runsPage'

function run(id: string, startedAt: string): RunWithLogs {
  return {
    id,
    clientRunId: id,
    deviceId: 'd-1',
    status: 'succeeded',
    triggerKind: 'schedule',
    scheduledDueTime: null,
    startedAt,
    finishedAt: null,
    supersededBy: null,
    logs: [],
  }
}

describe('runsPage', () => {
  test('initial state: nothing loaded, one page worth asking for', () => {
    expect(initialRunsPage()).toEqual({ runs: [], cursor: null, hasMore: true })
  })

  test('first page: runs kept newest-first, cursor = the page\u2019s last startedAt', () => {
    const state = pageLoaded(initialRunsPage(), [run('r1', '2026-11-26T10:00:03Z'), run('r2', '2026-11-26T10:00:01Z')], 2)
    expect(state.cursor).toBe('2026-11-26T10:00:01Z')
    expect(state.hasMore).toBe(true)
    expect(state.runs.map((r) => r.id)).toEqual(['r1', 'r2'])
  })

  test('a full page keeps hasMore; a short page proves the end', () => {
    let state = pageLoaded(initialRunsPage(), Array.from({ length: 3 }, (_, i) => run(`a${i}`, `2026-11-26T10:0${i}:00Z`)), 3)
    expect(state.hasMore).toBe(true)
    state = pageLoaded(state, [run('old', '2026-11-20T10:00:00Z')], 3)
    expect(state.hasMore).toBe(false)
    expect(state.cursor).toBe('2026-11-20T10:00:00Z')
    expect(state.runs).toHaveLength(4)
  })

  test('an empty page flips hasMore off and keeps the previous cursor', () => {
    const state = pageLoaded(initialRunsPage(), [run('r1', '2026-11-26T10:00:00Z')], 20)
    const afterEmpty = pageLoaded(state, [], 20)
    expect(afterEmpty.hasMore).toBe(false)
    expect(afterEmpty.cursor).toBe('2026-11-26T10:00:00Z')
    expect(afterEmpty.runs).toHaveLength(1)
  })

  test('a non-positive limit is a programmer error, not a silent empty history', () => {
    expect(() => pageLoaded(initialRunsPage(), [], 0)).toThrow(/invalid limit/)
  })
})
