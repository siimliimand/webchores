/**
 * "Save data" (simplify-saving-data): which values the card offers, which values nothing saves yet, and where
 * the saving step stands in the log. Pure: the log in, plain data out; no page, no file, no AI.
 */

import type { RecordingStep } from '@bwa/workflow-schema'
import { toCondition } from './condition'
import { openRepeat, repeatsOf, type Repeat } from './repeat'

/** The value of the open page's address and the day of the run, next to the values the user read. */
export const ADDRESS_VALUE = 'page_url'
export const DATE_VALUE = 'run_date'

export interface SavingValue {
  /** The placeholder name: a read value's own name, `page_url` or `run_date`. */
  id: string
  /** The column the step gives it. */
  column: string
  kind: 'read' | 'address' | 'date'
  /** The step that reads it. */
  stepId?: string
  /** The value decides which items are done. */
  checked?: true
}

/** Where a saving step stands: inside the repeat with this first step, or outside every repeat. */
export interface SavingScope {
  repeatId: string | null
}

const isPlainRead = (step: RecordingStep): step is RecordingStep & { type: 'extract'; set: string } =>
  step.type === 'extract' && step.set !== undefined && step.capture.condition === undefined && step.capture.conditionOf === undefined

/** A value the user had read by name and that also decides which items are done: it can be saved, but is not ticked by itself. */
const isCheckedRead = (step: RecordingStep): step is RecordingStep & { type: 'extract'; set: string } =>
  step.type === 'extract' && step.set !== undefined && step.capture.condition !== undefined && !/^cond_\d+$/.test(step.set)

/** The step that saves, or null. A workflow has at most one. */
export type SavingStep = Extract<RecordingStep, { type: 'collect' }>

export function savingStepOf(log: ReadonlyArray<RecordingStep>): SavingStep | null {
  return log.find((step): step is SavingStep => step.type === 'collect') ?? null
}

/** The repeat of the log a step belongs to. */
function repeatOfStep(log: ReadonlyArray<RecordingStep>, stepId: string): Repeat | null {
  return repeatsOf(log).find((repeat) => repeat.steps.some((step) => step.id === stepId)) ?? null
}

/** True when the step belongs to a repeat that has ended: a step made now could not join it. */
export function closedRepeatOfStep(log: ReadonlyArray<RecordingStep>, stepId: string): boolean {
  return repeatOfStep(log, stepId)?.closed === true
}

/** The kind of file a saving step writes, in the AI's words. */
export function savedKind(step: SavingStep): 'csv' | 'sheet' | 'doc' {
  return step.to === 'google_doc' ? 'doc' : step.to === 'google_sheet' ? 'sheet' : 'csv'
}

/** A new saving step goes where the user is: in the open repeat, else outside. A step that exists stays in its own. */
export function savingScope(log: ReadonlyArray<RecordingStep>): SavingScope {
  const saving = savingStepOf(log)
  if (saving !== null) return { repeatId: repeatOfStep(log, saving.id)?.firstId ?? null }
  return { repeatId: openRepeat(log)?.firstId ?? null }
}

/** The values the card can save in a scope; a value of another repeat belongs to other items and is not offered. */
export function offeredValues(log: ReadonlyArray<RecordingStep>, scope: SavingScope): SavingValue[] {
  const repeats = repeatsOf(log)
  const inAnyRepeat = new Set(repeats.flatMap((repeat) => repeat.steps.map((step) => step.id)))
  const own = new Set(repeats.find((repeat) => repeat.firstId === scope.repeatId)?.steps.map((step) => step.id) ?? [])
  const reads = log.filter((step) => isPlainRead(step) || isCheckedRead(step)).filter((step) => (scope.repeatId === null ? !inAnyRepeat.has(step.id) : own.has(step.id)))
  const taken = new Set<string>()
  const unique = (column: string): string => {
    let name = column
    for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${column} ${n}`
    taken.add(name.toLowerCase())
    return name
  }
  const values: SavingValue[] = reads.map((step) => ({ id: step.set, column: unique(step.set), kind: 'read', stepId: step.id, ...(isCheckedRead(step) ? { checked: true as const } : {}) }))
  values.push({ id: ADDRESS_VALUE, column: unique('URL'), kind: 'address' })
  values.push({ id: DATE_VALUE, column: unique('Date'), kind: 'date' })
  return values
}

/** What the card ticks at first: the read values and the address inside a repeat; outside also the date. */
export function defaultTicks(values: ReadonlyArray<SavingValue>, scope: SavingScope): string[] {
  return values.filter((value) => value.checked !== true && (value.kind === 'date' ? scope.repeatId === null : true)).map((value) => value.id)
}

/** The names of values that were read and that no saving step uses; the note beside "Save data". */
export function unsavedReads(log: ReadonlyArray<RecordingStep>): string[] {
  const saving = savingStepOf(log)
  const used = new Set(Object.values(saving?.values ?? {}).flatMap((template) => [...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((match) => match[1]!)))
  return log.filter(isPlainRead).filter((step) => !used.has(step.set)).map((step) => step.set)
}

/** True when a value was read, so there is something to save. */
export function hasReads(log: ReadonlyArray<RecordingStep>): boolean {
  return log.some(isPlainRead)
}

/** True when "Save data" is offered: a value was read, a repeat is open (each item has an address to save), or a step saves already. */
export function canSave(log: ReadonlyArray<RecordingStep>): boolean {
  return hasReads(log) || openRepeat(log) !== null || savingStepOf(log) !== null
}

/** The value ids a saving step saves, from its `{{…}}` templates. */
export function ticksOfStep(step: SavingStep): string[] {
  return Object.values(step.values ?? {}).flatMap((template) => [...template.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)].map((match) => match[1]!))
}

/**
 * Where the saving step stands in a log WITHOUT it: after the last value it saves, and not before the place it had.
 * Reads that come later in the same repeat or path are therefore never behind it.
 */
export function placeOfSaving(withoutIt: ReadonlyArray<RecordingStep>, oldIndex: number | null, ticked: ReadonlyArray<SavingValue>): number {
  let after = oldIndex ?? withoutIt.length
  for (const value of ticked) {
    if (value.stepId === undefined) continue
    const at = withoutIt.findIndex((step) => step.id === value.stepId)
    if (at !== -1) after = Math.max(after, at + 1)
  }
  return Math.min(after, withoutIt.length)
}

/** Ids follow the order again, with everything that names another step following them. */
export function renumberLog(log: ReadonlyArray<RecordingStep>): { log: RecordingStep[]; ids: Map<string, string> } {
  const ids = new Map(log.map((step, position) => [step.id, `s${position + 1}`]))
  const renumber = (id: string): string => ids.get(id) ?? id
  return {
    ids,
    log: log.map((step) => {
      const capture = { ...step.capture }
      if (capture.conditionOf !== undefined) capture.conditionOf = renumber(capture.conditionOf)
      if (capture.path !== undefined) capture.path = { ...capture.path, condition: renumber(capture.path.condition) }
      if (capture.condition !== undefined) {
        const condition = toCondition(step.id, capture.condition)
        capture.condition = { ...condition, comparisons: condition.comparisons.map((comparison) => ({ ...comparison, read: renumber(comparison.read) })) }
      }
      return { ...step, id: renumber(step.id), capture } as RecordingStep
    }),
  }
}
