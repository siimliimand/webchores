/**
 * Pauses of a repeat (add-nested-repeats-pauses-and-live-rows, design decision 2).
 * Pure: no clock and no random numbers; the interpreter draws the length.
 */

export const PAUSE_UNITS = ['seconds', 'minutes', 'hours', 'days', 'weeks', 'months'] as const
export type PauseUnit = (typeof PAUSE_UNITS)[number]

export interface Pause {
  unit: PauseUnit
  min: number
  max?: number | undefined
}

/** A month counts as 30 days. */
export const SECONDS_PER_UNIT: Record<PauseUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
  days: 86_400,
  weeks: 7 * 86_400,
  months: 30 * 86_400,
}

/** No pause is longer than this. */
export const MAX_PAUSE_SECONDS = 365 * 86_400

/** The pauses a repeat has when it declares none: between items 2 to 6 s, between result pages 5 to 15 s. */
export const DEFAULT_ITEM_PAUSE: Pause = { unit: 'seconds', min: 2, max: 6 }
export const DEFAULT_PAGE_PAUSE: Pause = { unit: 'seconds', min: 5, max: 15 }

export function pauseRangeSeconds(pause: Pause): { low: number; high: number } {
  const factor = SECONDS_PER_UNIT[pause.unit]
  return { low: pause.min * factor, high: (pause.max ?? pause.min) * factor }
}

/** The length of one pause in seconds; `random` is a number in [0, 1). */
export function drawPauseSeconds(pause: Pause, random: number): number {
  const { low, high } = pauseRangeSeconds(pause)
  return Math.round(low + (high - low) * random)
}

const SINGULAR: Record<PauseUnit, string> = { seconds: 'second', minutes: 'minute', hours: 'hour', days: 'day', weeks: 'week', months: 'month' }

/** "3 to 8 seconds", "1 hour". */
export function describePause(pause: Pause): string {
  const { min, max } = pause
  if (max === undefined || max === min) return `${min} ${min === 1 ? SINGULAR[pause.unit] : pause.unit}`
  return `${min} to ${max} ${pause.unit}`
}

/** Why a pause cannot be used, in the user's words, or null. */
export function pauseProblem(pause: Pause): string | null {
  if (!PAUSE_UNITS.includes(pause.unit)) return 'Choose seconds, minutes, hours, days, weeks or months.'
  if (!Number.isFinite(pause.min) || pause.min < 0) return 'The pause must be a number, 0 or more.'
  if (pause.max !== undefined && (!Number.isFinite(pause.max) || pause.max < 0)) return 'The pause must be a number, 0 or more.'
  if (pause.max !== undefined && pause.min > pause.max) return 'The lowest amount is above the highest: swap them.'
  if (pauseRangeSeconds(pause).high > MAX_PAUSE_SECONDS) return 'A pause can be at most 365 days.'
  return null
}

/**
 * The longest single pause a document can take, in seconds: the highest end of every repeat's pause between items
 * (and between result pages when it has them), the defaults standing in for what is not declared. 0 without repeats.
 */
export function longestPauseSeconds(doc: { steps: ReadonlyArray<{ type: string; each?: unknown; pages?: unknown; pause?: { items?: Pause; pages?: Pause } }> }): number {
  let longest = 0
  for (const step of doc.steps) {
    if (step.type !== 'loop' || step.each === undefined) continue
    longest = Math.max(longest, pauseRangeSeconds(step.pause?.items ?? DEFAULT_ITEM_PAUSE).high)
    if (step.pages !== undefined) longest = Math.max(longest, pauseRangeSeconds(step.pause?.pages ?? DEFAULT_PAGE_PAUSE).high)
  }
  return longest
}
