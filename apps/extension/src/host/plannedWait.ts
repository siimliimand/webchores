/**
 * The planned waits of a run: a repeat's pause, and the wait before an item is tried again. The host holds the
 * run for them and the adapter's step pump must not deliver a step while one runs: the machine takes a step
 * event at a pause point as "the pause is served".
 */

import type { RunState } from '@bwa/interpreter'

/** The moment the run's planned wait ends; null when none is running at `now`. */
export function plannedWaitEnd(state: RunState, now: Date): number | null {
  const stamps = [state.pause?.until, state.progress?.retryAt, ...(state.innerProgress ?? []).map((level) => level.retryAt)]
    .filter((stamp): stamp is string => stamp !== undefined)
    .map((stamp) => Date.parse(stamp))
    .filter((stamp) => Number.isFinite(stamp))
  if (stamps.length === 0) return null
  const latest = Math.max(...stamps)
  return latest > now.getTime() ? latest : null
}

/** The state with its planned wait over (the time came, or the user pressed "Go on now"). The pause record stays: it says the pause is served. */
export function endPlannedWait(state: RunState, now: Date): RunState {
  return {
    ...state,
    ...(state.pause !== undefined ? { pause: { ...state.pause, until: now.toISOString() } } : {}),
    ...(state.progress !== undefined ? { progress: { ...state.progress, retryAt: undefined } } : {}),
    ...(state.innerProgress !== undefined ? { innerProgress: state.innerProgress.map((level) => ({ ...level, retryAt: undefined })) } : {}),
  }
}
