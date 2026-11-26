/**
 * The run-history pagination state machine (GET /workflows/:id/runs, keyset
 * on `before`). Pure module so the "Load older" flow is fully testable in
 * plain Node: a page is appended only through `pageLoaded`, which keeps the
 * newest-first order, advances the cursor to the page's last `startedAt`
 * (the keyset the backend paginates on), and decides `hasMore` by comparing
 * the page size with the requested limit.
 */

import type { RunWithLogs } from './api'

export interface RunsPageState {
  /** Accumulated runs, newest first (the backend returns each page sorted). */
  runs: RunWithLogs[]
  /** `before` cursor for the next request: the OLDEST loaded run's `startedAt` (exclusive keyset); null until a page has loaded. */
  cursor: string | null
  /** Whether an older page may exist (false ⇒ hide "Load older"). */
  hasMore: boolean
}

/** Fresh state: nothing loaded, one page still worth asking for. */
export function initialRunsPage(): RunsPageState {
  return { runs: [], cursor: null, hasMore: true }
}

/**
 * Folds a fetched page into the state. `hasMore` stays true only when the
 * page filled the limit — a short page proves the end (the backend has no
 * total count). An empty first page flips `hasMore` off immediately.
 */
export function pageLoaded(state: RunsPageState, fetched: RunWithLogs[], limit: number): RunsPageState {
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`runsPage: invalid limit ${limit}`)
  const runs = [...state.runs, ...fetched]
  const last = fetched.at(-1)
  return {
    runs,
    cursor: last === undefined ? state.cursor : last.startedAt,
    hasMore: fetched.length >= limit,
  }
}
