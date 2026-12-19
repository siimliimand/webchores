/**
 * The turn after each step of an AI-led session (add-ai-led-building 4.2,
 * design decision 4), made from the session's confirmed steps. A read is
 * reported by its name only: no value read from a page is given to this module,
 * so none can be sent.
 */

import { buildLedTurn, type DraftingTurn, type LedConfirmedStep, type LedCorrection, type LedOutline, type LedRefusedStep } from '@bwa/drafting'
import type { RecordingStep } from '@bwa/workflow-schema'
import { stepLineOf } from './log'
import { closedRepeatAtEnd, openRepeatLevels, repeatsOf } from './repeat'

export interface LedTurnSource {
  /** The user's sentence, sent every turn. */
  goal: string
  origin: string
  log: readonly RecordingStep[]
  refused?: readonly LedRefusedStep[]
  corrections?: readonly LedCorrection[]
  /** What happened with the last step, in the extension's words. */
  lastResult?: string
  first?: boolean
  outline: LedOutline
}

/** The confirmed steps as the AI reads them, with the repeat each one belongs to. */
export function confirmedStepsOf(log: readonly RecordingStep[]): LedConfirmedStep[] {
  const repeated = new Map<string, 'open' | 'done'>()
  // Outer repeats come first, so an open inner one keeps the last word on its own steps.
  for (const repeat of repeatsOf(log)) for (const step of repeat.steps) repeated.set(step.id, repeat.closed ? 'done' : 'open')
  return log.map((step) => {
    const state = repeated.get(step.id)
    return {
      sentence: stepLineOf(step),
      ...(step.type === 'extract' && step.set !== undefined ? { read: step.set } : {}),
      ...(state !== undefined ? { repeated: state } : {}),
    }
  })
}

/** Names of values that were read and are in no row yet. A value only a condition looks at is not waiting to be saved. */
export function unsavedReads(log: readonly RecordingStep[]): string[] {
  const saved = new Set<string>()
  for (const step of log) if (step.type === 'collect') for (const value of Object.values(step.values ?? {})) saved.add(String(value).replace(/^\{\{|\}\}$/g, ''))
  const names = log.flatMap((step) =>
    step.type === 'extract' && step.set !== undefined && step.capture.condition === undefined && step.capture.conditionOf === undefined && !saved.has(step.set) ? [step.set] : [],
  )
  return [...new Set(names)]
}

export function ledTurnOf(source: LedTurnSource): DraftingTurn {
  const log = [...source.log]
  return buildLedTurn({
    sentence: source.goal,
    site: source.origin,
    confirmed: confirmedStepsOf(log),
    refused: source.refused ?? [],
    corrections: source.corrections ?? [],
    repeatLevel: openRepeatLevels(log),
    unsaved: unsavedReads(log),
    ...(closedRepeatAtEnd(log) !== null && source.outline.entries.some((entry) => entry.pager === true) ? { pagesPossible: true } : {}),
    ...(source.lastResult !== undefined ? { lastResult: source.lastResult } : {}),
    ...(source.first === true ? { first: true } : {}),
    outline: source.outline,
  })
}
