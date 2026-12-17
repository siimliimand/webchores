/**
 * Changing a confirmed step (add-ai-judged-steps design decision 8): what may
 * be changed, how the new step takes the old one's place in the log, and which
 * later steps can no longer mean the same. Pure: logs in, logs out, no page.
 */

import type { RecordingStep } from '@bwa/workflow-schema'
import { toCondition, type CaptureComparison } from './condition'
import { repeatsOf } from './repeat'

type Path = { condition: string; side: 'then' | 'else' }

const isPlainRead = (step: RecordingStep): step is RecordingStep & { type: 'extract'; set: string } =>
  step.type === 'extract' && step.set !== undefined && step.capture.condition === undefined && step.capture.conditionOf === undefined

/** The locators that lead to the step's own element; empty for a step that has none (a way back, a tab, a row). */
export function elementLocatorsOf(step: RecordingStep): string[] {
  if (step.type === 'collect' || step.type === 'tab' || step.capture.endsEach === true) return []
  if (step.type === 'navigate') {
    // A page opened from a link: the log keeps its address, and the link by its words.
    const { role, name } = step.capture.a11y ?? {}
    if (name === undefined || name === '') return []
    return [`role=${role ?? 'link'}[name="${name}"]`, `text=${name}`]
  }
  const locators = 'target' in step && step.target !== undefined ? step.target.locators : []
  return locators.filter((locator) => locator !== 'css=body')
}

/** True when the step acts on or reads an element the user can point at again. */
export function isChangeable(step: RecordingStep): boolean {
  return step.capture.pages === undefined && elementLocatorsOf(step).length > 0
}

/** What of the step can be changed in place, without the page. */
export function editableOf(log: ReadonlyArray<RecordingStep>, step: RecordingStep): { name?: string; file?: string; comparison?: CaptureComparison } | null {
  if (isPlainRead(step)) return { name: step.set }
  if (step.type === 'collect') return { file: step.saveAs ?? '' }
  const comparison = comparisonOf(log, step)
  return comparison === null ? null : { comparison }
}

/** The comparison a condition step, or a further read of one, makes with its value. */
export function comparisonOf(log: ReadonlyArray<RecordingStep>, step: RecordingStep): CaptureComparison | null {
  const owner = step.capture.condition !== undefined ? step : log.find((other) => other.id === step.capture.conditionOf)
  if (owner?.capture.condition === undefined) return null
  return toCondition(owner.id, owner.capture.condition).comparisons.find((comparison) => comparison.read === step.id) ?? null
}

/** The log with one comparison replaced. */
export function withComparison(log: ReadonlyArray<RecordingStep>, comparison: CaptureComparison): RecordingStep[] {
  return log.map((step) => {
    if (step.capture.condition === undefined) return step
    const condition = toCondition(step.id, step.capture.condition)
    if (!condition.comparisons.some((other) => other.read === comparison.read)) return step
    return withCondition(step, { ...condition, comparisons: condition.comparisons.map((other) => (other.read === comparison.read ? comparison : other)) })
  })
}

function withCondition(step: RecordingStep, condition: ReturnType<typeof toCondition>): RecordingStep {
  return { ...step, capture: { ...step.capture, condition } } as RecordingStep
}

/** The first `count` steps as a log of their own: a condition keeps only the comparisons whose read is still there. */
export function logUpTo(log: ReadonlyArray<RecordingStep>, count: number): RecordingStep[] {
  const kept = log.slice(0, count)
  const ids = new Set(kept.map((step) => step.id))
  return kept.map((step) => {
    if (step.capture.condition === undefined) return step
    const condition = toCondition(step.id, step.capture.condition)
    return withCondition(step, { ...condition, comparisons: condition.comparisons.filter((comparison) => ids.has(comparison.read)) })
  })
}

function usesName(step: RecordingStep, name: string): boolean {
  const { capture: _capture, ...own } = step
  void _capture
  return JSON.stringify(own).includes(`{{${name}}}`)
}

/** The first step after `index` that uses the value read there, or null. */
export function userOfValue(log: ReadonlyArray<RecordingStep>, index: number): RecordingStep | null {
  const step = log[index]
  if (step === undefined || !isPlainRead(step)) return null
  return log.slice(index + 1).find((other) => usesName(other, step.set)) ?? null
}

/** The steps with a value under its new name, wherever it is used; a row's column of that name follows. */
export function renameValue(steps: ReadonlyArray<RecordingStep>, from: string, to: string): RecordingStep[] {
  const inText = (value: unknown): unknown => {
    if (typeof value === 'string') return value.split(`{{${from}}}`).join(`{{${to}}}`)
    if (Array.isArray(value)) return value.map(inText)
    if (typeof value === 'object' && value !== null) return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, inText(inner)]))
    return value
  }
  return steps.map((step) => {
    if (!usesName(step, from)) return step
    const { capture, ...own } = step
    const next = { ...(inText(own) as object), capture } as RecordingStep
    if (next.type !== 'collect' || next.values === undefined || !(from in next.values) || to in next.values) return next
    const column = (name: string): string => (name === from ? to : name)
    return {
      ...next,
      values: Object.fromEntries(Object.entries(next.values).map(([name, value]) => [column(name), value])),
      ...(next.key !== undefined ? { key: next.key.map(column) } : {}),
    } as RecordingStep
  })
}

/** Whether and how a step starts a repeat: a change of this changes what every later step means. */
function repeatKind(step: RecordingStep): 'none' | 'open' | 'rows' | 'download' {
  if (step.capture.each === undefined) return 'none'
  return step.type === 'download' ? 'download' : step.capture.inItem === true ? 'rows' : 'open'
}

/**
 * The whole log with the newly confirmed step (the last of `changed`) in the
 * place of the old one: it takes the old id, a renamed value is renamed in the
 * later steps, and a condition keeps its other comparisons, join and choice.
 * `brokenAt`: the first later step that cannot mean the same any more whatever
 * the page shows, or null.
 */
export function mergeChanged(before: ReadonlyArray<RecordingStep>, index: number, changed: ReadonlyArray<RecordingStep>): { log: RecordingStep[]; brokenAt: number | null } {
  const old = before[index] as RecordingStep
  const raw = changed[index] as RecordingStep
  const sameId = (id: string): string => (id === raw.id ? old.id : id)
  const ownComparison = ((): CaptureComparison | null => {
    const found = comparisonOf(changed, raw)
    return found === null ? null : { ...found, read: old.id }
  })()

  let next = { ...raw, id: old.id } as RecordingStep
  if (raw.capture.condition !== undefined) {
    const made = toCondition(raw.id, raw.capture.condition)
    const kept = old.capture.condition !== undefined ? toCondition(old.id, old.capture.condition) : null
    next = withCondition(next, {
      ...(kept ?? made),
      comparisons: (kept ?? made).comparisons.map((comparison) => (sameId(comparison.read) === old.id && ownComparison !== null ? ownComparison : comparison)),
    })
  }

  const first = before.slice(0, index).map((step) => {
    if (step.capture.condition === undefined) return step
    const condition = toCondition(step.id, step.capture.condition)
    const joinsThis = raw.capture.conditionOf === step.id
    if (old.capture.conditionOf === step.id) {
      return withCondition(step, {
        ...condition,
        comparisons: condition.comparisons.flatMap((comparison) => (comparison.read !== old.id ? [comparison] : joinsThis && ownComparison !== null ? [ownComparison] : [])),
      })
    }
    return joinsThis && ownComparison !== null ? withCondition(step, { ...condition, comparisons: [...condition.comparisons, ownComparison] }) : step
  })

  let later = before.slice(index + 1)
  if (isPlainRead(old) && isPlainRead(raw) && raw.set !== old.set) later = renameValue(later, old.set, raw.set)
  const log = [...first, next, ...later]

  const broken: number[] = []
  if (repeatKind(old) !== repeatKind(next)) {
    const inOldRepeat = repeatsOf(before).some((repeat) => repeat.firstId === old.id && repeat.steps.length > 1)
    if (inOldRepeat || (repeatKind(next) !== 'none' && later.length > 0)) broken.push(index + 1)
  }
  // The further comparisons and the paths hang on the condition: without it they have nothing to follow.
  const owner = old.capture.condition !== undefined ? old.id : old.capture.conditionOf
  const stillPart = old.capture.condition !== undefined ? next.capture.condition !== undefined : next.capture.conditionOf === old.capture.conditionOf
  if (owner !== undefined && !stillPart) {
    const at = log.findIndex((step, position) => position > index && (step.capture.conditionOf === owner || step.capture.path?.condition === owner))
    if (at !== -1) broken.push(at)
  }
  return { log, brokenAt: broken.length > 0 ? Math.min(...broken) : null }
}

/** The path that is open when `log` is cut before step `at`: the one the next step was made in. */
export function openPathBefore(log: ReadonlyArray<RecordingStep>, at: number): Path | null {
  const kept = log.slice(0, at)
  const path = log[at]?.capture.path
  if (path !== undefined) return kept.some((step) => step.id === path.condition && step.capture.condition !== undefined) ? path : null
  // Cut right after a condition that has two paths: the first one begins.
  const last = kept.at(-1)
  const owner = last?.capture.condition !== undefined ? last : kept.find((step) => step.id === last?.capture.conditionOf)
  if (owner?.capture.condition === undefined || toCondition(owner.id, owner.capture.condition).otherwise !== 'path') return null
  return { condition: owner.id, side: 'then' }
}
