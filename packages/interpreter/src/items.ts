/**
 * What a long job keeps about its items (add-builder-conditions-and-paging,
 * group 9): which items are done, which are set aside, how many failed in a
 * row. Pure helpers only — the host stores the result, the machine decides.
 */

import type { CollectedRows, ItemProgress } from './runState'
import type { ItemIdentityRead } from './adapter'

/** Pauses before another attempt at the same item, in order (ms): 30 s, 2 min, 10 min. */
export const ITEM_RETRY_PAUSES_MS: readonly number[] = [30_000, 120_000, 600_000]
/** Failed items in a row that stop the job. */
export const ITEM_FAIL_STREAK_STOP = 5
/** Items that must have been tried before the share of failures counts. */
export const ITEM_FAIL_SHARE_MIN_TRIED = 50
/** The share of failed items above which the job stops. */
export const ITEM_FAIL_SHARE_STOP = 0.1
/** The longest an item's text may be when it stands for the item. */
const IDENTITY_TEXT_MAX = 200

export function emptyProgress(loopStepId: string): ItemProgress {
  return { loopStepId, done: [], aside: [], leftOut: [], skipped: 0, tried: 0, failed: 0, failStreak: 0, pageUrls: [] }
}

/** Two 32-bit FNV-1a hashes side by side: only equality matters, and the text never has to be kept. */
export function hashIdentity(text: string): string {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ 0x9e3779b9
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    a = Math.imul(a ^ code, 0x01000193) >>> 0
    b = Math.imul(b ^ code, 0x85ebca6b) >>> 0
    b = (b ^ (b >>> 13)) >>> 0
  }
  return `${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`
}

function withoutFragment(url: string): string {
  const hash = url.indexOf('#')
  return hash < 0 ? url : url.slice(0, hash)
}

/**
 * The identity of every item of a page, in page order: the link without its
 * `#…` part, else the text; equal ones get a counter, so two ads that look
 * alike are still two.
 */
export function identitiesOf(read: ItemIdentityRead): Array<{ id: string; link?: string }> {
  const seen = new Map<string, number>()
  return read.items.map((item) => {
    const link = item.link !== undefined && item.link !== '' ? withoutFragment(item.link) : undefined
    const raw = link ?? item.text.replace(/\s+/g, ' ').trim().slice(0, IDENTITY_TEXT_MAX)
    const count = (seen.get(raw) ?? 0) + 1
    seen.set(raw, count)
    return { id: hashIdentity(count === 1 ? raw : `${raw}#${count}`), ...(link !== undefined ? { link } : {}) }
  })
}

/** How many rows each collect step holds now: the mark an item starts from. */
export function rowMarksOf(pending: CollectedRows[] | undefined): Record<string, number> {
  const marks: Record<string, number> = {}
  for (const entry of pending ?? []) marks[entry.stepId] = entry.rows.length
  return marks
}

/** Drops the rows an unfinished item added, so doing it again does not double them. */
export function trimRows(pending: CollectedRows[] | undefined, marks: Record<string, number> | undefined): CollectedRows[] | undefined {
  if (pending === undefined || marks === undefined) return pending
  const trimmed = pending
    .map((entry) => ({ ...entry, rows: entry.rows.slice(0, marks[entry.stepId] ?? 0) }))
    .filter((entry) => entry.rows.length > 0)
  return trimmed.length === 0 ? undefined : trimmed
}

/** What to do with a failed step inside an item. */
export type ItemFailureKind = 'transient' | 'aside' | 'ends-run'

const ENDS_RUN_CODES: ReadonlySet<string> = new Set([
  'OFF_SITE',
  'ADAPTER_REJECTED',
  'DOWNLOADS_UNAVAILABLE',
  'SEEN_ITEMS_UNAVAILABLE',
  'EXECUTOR_MISSING',
  'RESTART_BUDGET_EXHAUSTED',
  'NO_MORE_ROWS',
  'PAYMENT_BUTTON',
])

/**
 * Design decision 14: a page that did not load, a timeout or a lost page is
 * tried again later; something not found, ambiguous or a failed check puts
 * the item aside at once; refusals, the site boundary, permissions and a
 * full collection end the run as before.
 */
export function classifyItemFailure(failure: { code: string; stepType: string; pauseSchedule?: boolean }): ItemFailureKind {
  if (failure.pauseSchedule === true || ENDS_RUN_CODES.has(failure.code)) return 'ends-run'
  switch (failure.code) {
    case 'BROKEN_PAGE':
    case 'STEP_DEADLINE':
      return 'transient'
    case 'EXPECT_MISMATCH':
      return failure.stepType === 'navigate' ? 'transient' : 'aside'
    case 'LOCATOR_MISS':
    case 'AMBIGUOUS_MATCH':
      return 'aside'
    default:
      return 'ends-run'
  }
}

/** True when so many items failed that the job stops. */
export function tooManyFailures(progress: ItemProgress): boolean {
  if (progress.failStreak >= ITEM_FAIL_STREAK_STOP) return true
  return progress.tried >= ITEM_FAIL_SHARE_MIN_TRIED && progress.failed / progress.tried > ITEM_FAIL_SHARE_STOP
}

/** The counts that ride a run's result: no link, no text, no row. */
export function progressCounts(progress: ItemProgress | undefined): { done: number; leftOut: number; skipped: number } | null {
  if (progress === undefined) return null
  return { done: progress.done.length, leftOut: progress.leftOut.length + progress.aside.length, skipped: progress.skipped }
}
