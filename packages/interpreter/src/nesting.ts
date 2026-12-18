/**
 * Repeats inside repeats and pauses (add-nested-repeats-pauses-and-live-rows).
 * Pure helpers over the run state: no clock, no random numbers of their own.
 *
 * `state.loop` is always the INNERMOST frame and `state.outerLoops` the frames
 * around it, outermost first; `state.progress` is the OUTERMOST repeat's
 * progress and `state.innerProgress` the progress of repeats inside another.
 * A run with one repeat looks exactly as it always did.
 */

import type { WorkflowDocument, WorkflowStep, Pause } from '@bwa/workflow-schema'
import { DEFAULT_ITEM_PAUSE, DEFAULT_PAGE_PAUSE, drawPauseSeconds, describePause } from '@bwa/workflow-schema'
import type { ItemProgress, LoopFrame, PauseRecord, RunState } from './runState'

type LoopStep = Extract<WorkflowStep, { type: 'loop' }>

/** The most items all repeats of one run open together. */
export const MAX_ITEMS_OPENED = 10_000

/** An unfinished job continues by itself only within this long after its last finished item (not counting planned pauses). */
export const CONTINUE_WITHIN_MS = 7 * 24 * 3_600_000

/**
 * When the week limit starts counting: the later of the last finished item (of any level) and the end of the
 * last planned pause. A pause that is still going on (or ends later than now) has not started the count yet.
 * Undefined when the run has finished no item and no pause: the limit does not apply.
 */
export function limitStartsAt(state: RunState): number | undefined {
  const times: number[] = []
  for (const progress of [state.progress, ...(state.innerProgress ?? [])]) {
    const at = progress?.lastFinishedAt === undefined ? NaN : Date.parse(progress.lastFinishedAt)
    if (Number.isFinite(at)) times.push(at)
  }
  if (state.pause !== undefined) {
    const until = Date.parse(state.pause.until)
    if (Number.isFinite(until)) times.push(until)
  }
  return times.length === 0 ? undefined : Math.max(...times)
}
/** A test run, trial or session try waits at most this long in a pause (seconds). */
export const DIAGNOSTIC_PAUSE_CAP_SECONDS = 5

/** True when the repeat is one of the steps of another repeat. */
export function isInnerLoop(doc: WorkflowDocument, loopId: string): boolean {
  return doc.steps.some((step) => step.type === 'loop' && step.id !== loopId && step.steps.includes(loopId))
}

/** The progress of one repeat, wherever it is kept. */
export function progressOf(state: RunState, loopId: string): ItemProgress | undefined {
  if (state.progress?.loopStepId === loopId) return state.progress
  return state.innerProgress?.find((candidate) => candidate.loopStepId === loopId)
}

/** Puts one repeat's progress back where it belongs. */
export function withProgressOf(doc: WorkflowDocument, state: RunState, progress: ItemProgress): RunState {
  if (state.progress === undefined || state.progress.loopStepId === progress.loopStepId || !isInnerLoop(doc, progress.loopStepId)) {
    return { ...state, progress }
  }
  const rest = (state.innerProgress ?? []).filter((candidate) => candidate.loopStepId !== progress.loopStepId)
  return { ...state, innerProgress: [...rest, progress] }
}

/** Takes one repeat's progress away (an inner repeat is over: its items belong to the outer item now). */
export function withoutProgressOf(state: RunState, loopId: string): RunState {
  if (state.innerProgress === undefined) return state
  const rest = state.innerProgress.filter((candidate) => candidate.loopStepId !== loopId)
  return { ...state, innerProgress: rest.length === 0 ? undefined : rest }
}

export interface Enclosing {
  /** The frame of the repeat around this one. */
  frame: LoopFrame
  /** True when this repeat's own frame is on the stack already (an item of it is being done, or its end pass runs). */
  pushed: boolean
}

/** The repeat around `loopId`, when that repeat is inside another one and that one is running. */
export function enclosingOf(state: RunState, loopId: string): Enclosing | undefined {
  const own = state.loop
  const outer = state.outerLoops?.at(-1)
  if (own?.loopStepId === loopId) return outer !== undefined && outer.bodyIds.includes(loopId) ? { frame: outer, pushed: true } : undefined
  if (own !== undefined && own.bodyIds.includes(loopId)) return { frame: own, pushed: false }
  if (own === undefined && outer !== undefined && outer.bodyIds.includes(loopId)) return { frame: outer, pushed: true }
  return undefined
}

export function pauseOf(step: LoopStep, which: 'items' | 'pages'): { pause: Pause; isDefault: boolean } {
  const own = step.pause?.[which]
  return own !== undefined ? { pause: own, isDefault: false } : { pause: which === 'items' ? DEFAULT_ITEM_PAUSE : DEFAULT_PAGE_PAUSE, isDefault: true }
}

export type PauseDecision =
  | { kind: 'go-on' }
  | { kind: 'wait'; record: PauseRecord; note?: string }

/**
 * Whether the repeat pauses at this point. `served` is the state's pause record: the same key means the pause
 * was started at this point and has been waited for.
 */
export function decidePause(args: {
  step: LoopStep
  which: 'items' | 'pages'
  key: string
  served: PauseRecord | undefined
  now: Date
  random: () => number
  diagnostic: boolean
}): PauseDecision {
  const { step, which, key, served, now, random, diagnostic } = args
  // The host waits until the pause is over before it sends the next step event, so a step run at a pause point
  // that was started already means the pause is served ("Go on now" is the same event, sent early).
  if (served?.key === key) return { kind: 'go-on' }
  const { pause } = pauseOf(step, which)
  const drawn = drawPauseSeconds(pause, random())
  if (drawn <= 0) return { kind: 'go-on' }
  const seconds = diagnostic ? Math.min(drawn, DIAGNOSTIC_PAUSE_CAP_SECONDS) : drawn
  const note =
    diagnostic && seconds < drawn
      ? `pause of ${describeSeconds(drawn)} ${which === 'items' ? 'between items' : 'between result pages'}, shortened to ${seconds} s in a test`
      : `pause of ${describeSeconds(drawn)} ${which === 'items' ? 'between items' : 'between result pages'} (${describePause(pause)})`
  return { kind: 'wait', record: { key, seconds, until: new Date(now.getTime() + seconds * 1000).toISOString() }, note }
}

function describeSeconds(seconds: number): string {
  if (seconds < 120) return `${seconds} s`
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`
  if (seconds < 172_800) return `${Math.round(seconds / 3600)} h`
  return `${Math.round(seconds / 86_400)} days`
}
