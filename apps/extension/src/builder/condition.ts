/**
 * The builder's condition (add-condition-paths-tabs-and-google-files, decision 4,
 * task 3.1): one or more comparisons joined by all/any, and what happens when it
 * is not met. Pure: no page, no chrome.*. Sessions saved before the change hold the
 * old one-text form; `toCondition` reads it as one comparison that skips the item.
 */

import { CONDITION_IS, evaluateComparison, type BranchOp, type CaptureComparison, type ConditionIs, type WorkflowStep } from '@bwa/workflow-schema'

export type { CaptureComparison, ConditionIs }

export interface Condition {
  join: 'all' | 'any'
  comparisons: CaptureComparison[]
  otherwise: 'skip' | 'path'
}

/** The old form, kept readable. */
export interface ConditionV1 {
  is: 'contains' | 'not_contains'
  text: string
  caption?: string
}

export type StoredCondition = Condition | ConditionV1

export const MAX_COMPARISONS = 10

export function isConditionV1(condition: StoredCondition): condition is ConditionV1 {
  return 'text' in condition
}

/** Reads either form as the new one. `readId` is the id of the extract log step that holds the value. */
export function toCondition(readId: string, condition: StoredCondition): Condition {
  if (!isConditionV1(condition)) return condition
  return { join: 'all', otherwise: 'skip', comparisons: [{ read: readId, is: condition.is, value: condition.text, ...(condition.caption !== undefined ? { caption: condition.caption } : {}) }] }
}

const OPS: Record<ConditionIs, BranchOp> = {
  contains: 'contains',
  not_contains: 'not_contains',
  equals: '==',
  not_equals: '!=',
  less: '<',
  less_or_equal: '<=',
  greater: '>',
  greater_or_equal: '>=',
  empty: '==',
  not_empty: '!=',
}

export const isNumberComparison = (is: ConditionIs): boolean => is === 'less' || is === 'less_or_equal' || is === 'greater' || is === 'greater_or_equal'
export const needsValue = (is: ConditionIs): boolean => is !== 'empty' && is !== 'not_empty'

export function branchOpFor(is: ConditionIs): BranchOp {
  return OPS[is]
}

export function isConditionIs(value: string): value is ConditionIs {
  return (CONDITION_IS as readonly string[]).includes(value)
}

export interface ComparisonVerdict {
  met: boolean
  /** A number comparison that could not read the value on the page (never the value itself). */
  unreadable?: 'left' | 'right'
  reason?: 'none' | 'several' | 'unclear'
}

export interface ConditionVerdict {
  /** One verdict for each comparison, in order. */
  comparisons: ComparisonVerdict[]
  met: boolean
}

/** What the card shows: each comparison's result and the whole, from the values read (by read id). */
export function evaluateCondition(condition: Condition, values: Readonly<Record<string, string>>): ConditionVerdict {
  const comparisons = condition.comparisons.map((comparison): ComparisonVerdict => {
    const left = values[comparison.read] ?? ''
    const right = needsValue(comparison.is) ? comparison.value : ''
    const number = comparison.as === 'number'
    return evaluateComparison(left, right, {
      op: OPS[comparison.is],
      ...(number ? { as: 'number' as const, ...(comparison.decimal !== undefined ? { decimal: comparison.decimal } : {}) } : { ignoreCase: true }),
    })
  })
  const met = condition.join === 'all' ? comparisons.every((entry) => entry.met) : comparisons.some((entry) => entry.met)
  return { comparisons, met }
}

/** A sentence for the card and the step list, never the value read. */
export function comparisonSentence(comparison: CaptureComparison): string {
  const words: Record<ConditionIs, string> = {
    contains: 'contains',
    not_contains: 'does not contain',
    equals: 'equals',
    not_equals: 'does not equal',
    less: 'is less than',
    less_or_equal: 'is at most',
    greater: 'is more than',
    greater_or_equal: 'is at least',
    empty: 'is empty',
    not_empty: 'is not empty',
  }
  return needsValue(comparison.is) ? `${words[comparison.is]} “${comparison.value}”` : words[comparison.is]
}

export function conditionSentence(condition: Condition, nameOf: (readId: string) => string = () => 'the value'): string {
  const parts = condition.comparisons.map((comparison) => `${nameOf(comparison.read)} ${comparisonSentence(comparison)}`)
  if (parts.length === 1) return parts[0] as string
  return parts.join(condition.join === 'all' ? ' and ' : ' or ')
}

type BranchStep = Extract<WorkflowStep, { type: 'branch' }>

/**
 * The comparison fields of a `branch` for this condition. `setOf` gives the
 * variable an extract step reads into. The first comparison fills `left/op/right`,
 * the rest go to `all` or `any`.
 */
export function branchComparisons(condition: Condition, setOf: (readId: string) => string): Pick<BranchStep, 'left' | 'op' | 'right' | 'ignoreCase' | 'as' | 'decimal' | 'all' | 'any'> {
  const one = (comparison: CaptureComparison) => ({
    left: `{{${setOf(comparison.read)}}}`,
    op: OPS[comparison.is],
    right: needsValue(comparison.is) ? comparison.value : '',
    ...(comparison.as === 'number'
      ? { as: 'number' as const, ...(comparison.decimal !== undefined ? { decimal: comparison.decimal } : {}) }
      : { ignoreCase: true as const }),
  })
  const [first, ...rest] = condition.comparisons as [CaptureComparison, ...CaptureComparison[]]
  return {
    ...one(first),
    ...(rest.length > 0 ? { [condition.join]: rest.map(one) } : {}),
  }
}
