import type { BranchOp } from './schema'
import { readNumber, type DecimalSign } from './numberReader'

/**
 * How one comparison of a `branch` decides (tasks 2.2 and 2.3 of
 * add-condition-paths-tabs-and-google-files). Pure, so the builder's trying
 * code and the interpreter compare in exactly the same way.
 */

export interface ComparisonInput {
  op: BranchOp
  ignoreCase?: boolean
  as?: 'number'
  decimal?: DecimalSign
}

export interface ComparisonResult {
  met: boolean
  /** Why a number comparison could not be made; never carries the value itself. */
  unreadable?: 'left' | 'right'
  reason?: 'none' | 'several' | 'unclear'
}

/** Text comparison; with both sides numeric the order operators compare numbers, as before this change. */
function compareText(left: string, right: string, op: BranchOp): boolean {
  switch (op) {
    case '==':
      return left === right
    case '!=':
      return left !== right
    case 'contains':
      return left.includes(right)
    case 'not_contains':
      return !left.includes(right)
    default: {
      const ln = left === '' ? Number.NaN : Number(left)
      const rn = right === '' ? Number.NaN : Number(right)
      if (Number.isFinite(ln) && Number.isFinite(rn)) return compareNumbers(ln, rn, op)
      if (op === '>') return left > right
      if (op === '<') return left < right
      if (op === '>=') return left >= right
      return left <= right
    }
  }
}

function compareNumbers(left: number, right: number, op: BranchOp): boolean {
  switch (op) {
    case '==':
      return left === right
    case '!=':
      return left !== right
    case '>':
      return left > right
    case '<':
      return left < right
    case '>=':
      return left >= right
    case '<=':
      return left <= right
    default:
      return false
  }
}

/** Decides one comparison of already resolved values. */
export function evaluateComparison(left: string, right: string, spec: ComparisonInput): ComparisonResult {
  if (spec.as === 'number') {
    const decimal = spec.decimal ?? '.'
    const a = readNumber(left, decimal)
    if (!a.ok) return { met: false, unreadable: 'left', reason: a.reason }
    const b = readNumber(right, decimal)
    if (!b.ok) return { met: false, unreadable: 'right', reason: b.reason }
    return { met: compareNumbers(a.value, b.value, spec.op) }
  }
  if (spec.ignoreCase === true) return { met: compareText(left.toLowerCase(), right.toLowerCase(), spec.op) }
  return { met: compareText(left, right, spec.op) }
}
