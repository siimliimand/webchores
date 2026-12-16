import { effectiveCatchUp } from './catchUp'
import {
  ACTING_STEP_TYPES,
  type CatchUpPolicy,
  type CasesDeclaration,
  type OnFailure,
  type StepType,
  type WorkflowDocument,
  type WorkflowStep,
} from './schema'
import { compareFingerprint } from './watch'

/**
 * The structural diff between two versions of one workflow document (task 1.2
 * of add-version-history-and-diff; design.md decisions 1-3).
 *
 * Decision 1: steps match by id, never by position. Same id in both versions
 * means a deep per-field compare (one `step-changed` record, one `FieldChange`
 * per differing key); an id rename honestly reads as one step removed plus one
 * step added. A changed position is only a move when the step's order among
 * the steps both versions KEEP (their longest common subsequence) changed, so
 * a step pushed down purely by an insertion before it is not a move. A step
 * both versions share that the subsequence dropped is genuinely displaced and
 * reported as moved too, so the diff still names every change.
 *
 * Decision 2: each change is a typed record; `render.ts` turns every record
 * into the same plain-language sentence the approval screen uses. Only
 * `render.ts` consumes these types.
 *
 * Decision 3: the returned list is in risk order (site added → effect changed
 * → new acting step → trigger or catch-up change → everything else), and
 * `isWarningChange` marks the records that also get the warning style (site
 * additions and effect changes). Catch-up is compared through
 * `effectiveCatchUp`, so BOTH an explicit `trigger.catchUp` change and a
 * derived flip (say, a new time-relative input default) surface as one
 * `catch-up-changed` — `catchUp` is deliberately not part of the
 * trigger-field compare.
 *
 * Ignored on purpose: `version` (two documents identical apart from the
 * version number MUST produce an empty list — spec), `schema`, `id`, `name`,
 * `kind`, `idempotencyKey`, and `changeNote` (the author's note is shown
 * separately as the author's words, never as part of the computed diff).
 *
 * Watch documents (add-watch-workflows design decision 4): a change to what
 * the compare watches — its source, the source extract's target or mode, its
 * key or its report mode — surfaces as ONE `baseline-reset` record on top of
 * the raw field records, so the approval screen can say "The next check
 * starts a new baseline" without re-deriving the fingerprint.
 */

/** One changed field, kept verbatim so a UI can expand the detail. */
export interface FieldChange {
  field: string
  /** Undefined when the field is newly added. */
  before?: unknown
  /** Undefined when the field was removed. */
  after?: unknown
}

export type WorkflowChange =
  | { kind: 'site-added'; host: string }
  | { kind: 'site-removed'; host: string }
  | { kind: 'step-added'; id: string; step: WorkflowStep; acting: boolean }
  | { kind: 'step-removed'; id: string }
  | { kind: 'step-moved'; id: string; from: number; to: number }
  | { kind: 'step-changed'; id: string; fields: FieldChange[] }
  | { kind: 'trigger-added' }
  | { kind: 'trigger-removed' }
  | { kind: 'trigger-changed'; fields: FieldChange[] } // cron, timezone, lateRunDays, lateRunHours, earlyCheck
  | { kind: 'catch-up-changed'; from: CatchUpPolicy; to: CatchUpPolicy }
  | { kind: 'baseline-reset' }
  | { kind: 'input-added'; name: string }
  | { kind: 'input-removed'; name: string }
  | { kind: 'input-changed'; name: string; fields: FieldChange[] } // type, default, required, remember
  | { kind: 'failure-added'; after: OnFailure }
  | { kind: 'failure-removed'; before: OnFailure }
  | { kind: 'failure-changed'; fields: FieldChange[] } // retry, then
  | { kind: 'cases-added'; after: CasesDeclaration }
  | { kind: 'cases-removed'; before: CasesDeclaration }
  | { kind: 'cases-changed'; fields: FieldChange[] }; // item, nothingFound, several

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function asRecord(value: object): Record<string, unknown> {
  return value as Record<string, unknown>
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Structural equality: documents are plain JSON (records, arrays, primitives). */
function deepEqual(x: unknown, y: unknown): boolean {
  if (x === y) return true
  if (Array.isArray(x) || Array.isArray(y)) {
    if (!Array.isArray(x) || !Array.isArray(y)) return false
    return x.length === y.length && x.every((item, index) => deepEqual(item, y[index]))
  }
  if (!isPlainObject(x) || !isPlainObject(y)) return false
  const xKeys = Object.keys(x)
  const yKeys = Object.keys(y)
  if (xKeys.length !== yKeys.length) return false
  return xKeys.every((key) => key in y && deepEqual(x[key], y[key]))
}

/**
 * One `FieldChange` per key (from the given names, or the union of both
 * records' keys) whose values differ. `before`/`after` stay verbatim —
 * objects and arrays included — so the UI can expand the detail.
 */
function fieldChanges(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  names?: readonly string[],
): FieldChange[] {
  const changes: FieldChange[] = []
  const keys = names ?? [...new Set([...Object.keys(before), ...Object.keys(after)])]
  for (const field of keys) {
    const oldValue = before[field]
    const newValue = after[field]
    if (!deepEqual(oldValue, newValue)) changes.push({ field, before: oldValue, after: newValue })
  }
  return changes
}

/**
 * Per-field compare of two steps sharing their id: the union of both steps'
 * keys, excluding nothing (a same-id type change is reported as `type`).
 * `target` is flattened one level, so a locator-list change reads as the
 * `locators` field (design decision 1 lists "locator list" and `within` as
 * reported fields) instead of an opaque target blob.
 */
function stepFieldChanges(before: WorkflowStep, after: WorkflowStep): FieldChange[] {
  const changes: FieldChange[] = []
  const oldStep = asRecord(before)
  const newStep = asRecord(after)
  const keys = [...new Set([...Object.keys(oldStep), ...Object.keys(newStep)])]
  for (const field of keys) {
    const oldValue = oldStep[field]
    const newValue = newStep[field]
    if (field === 'target' && isPlainObject(oldValue) && isPlainObject(newValue)) {
      changes.push(...fieldChanges(oldValue, newValue, ['locators', 'within', 'item']))
      continue
    }
    if (!deepEqual(oldValue, newValue)) changes.push({ field, before: oldValue, after: newValue })
  }
  return changes
}

function isActing(step: WorkflowStep): boolean {
  return (ACTING_STEP_TYPES as readonly StepType[]).includes(step.type)
}

/**
 * Longest common subsequence of the two id lists: the steps both versions
 * keep, in order. Pure LCS DP; document step lists are small.
 */
function commonStepIds(a: string[], b: string[]): string[] {
  const width = b.length + 1
  const lengths = new Array<number>((a.length + 1) * width).fill(0)
  const at = (i: number, j: number): number => lengths[i * width + j] ?? 0
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const ai = a[i - 1]
      const bj = b[j - 1]
      lengths[i * width + j] =
        ai !== undefined && ai === bj ? at(i - 1, j - 1) + 1 : Math.max(at(i - 1, j), at(i, j - 1))
    }
  }
  const kept: string[] = []
  let i = a.length
  let j = b.length
  while (i > 0 && j > 0) {
    const ai = a[i - 1]
    const bj = b[j - 1]
    if (ai === undefined || bj === undefined) break
    if (ai === bj) {
      kept.push(ai)
      i -= 1
      j -= 1
    } else if (at(i - 1, j) >= at(i, j - 1)) {
      i -= 1
    } else {
      j -= 1
    }
  }
  return kept.reverse()
}

// ---------------------------------------------------------------------------
// The diff
// ---------------------------------------------------------------------------

/** Diffs two versions of one workflow. Pure; returns changes in risk order (design decision 3). */
export function diffWorkflows(a: WorkflowDocument, b: WorkflowDocument): WorkflowChange[] {
  const changes: WorkflowChange[] = []

  // Sites (permissions.domains), compared as sets in declaration order.
  const aSites = new Set(a.permissions.domains)
  const bSites = new Set(b.permissions.domains)
  for (const host of b.permissions.domains) {
    if (!aSites.has(host)) changes.push({ kind: 'site-added', host })
  }
  for (const host of a.permissions.domains) {
    if (!bSites.has(host)) changes.push({ kind: 'site-removed', host })
  }

  // Steps, matched by id (design decision 1) — never by position. A rename
  // falls out as step-removed + step-added without any fuzzy matching.
  const aIds = new Set(a.steps.map((step) => step.id))
  const bIds = new Set(b.steps.map((step) => step.id))
  const bStepById = new Map<string, WorkflowStep>(b.steps.map((step) => [step.id, step] as const))
  const aOrder = a.steps.map((step) => step.id)
  const bOrder = b.steps.map((step) => step.id)

  for (const step of b.steps) {
    if (aIds.has(step.id)) continue
    changes.push({ kind: 'step-added', id: step.id, step, acting: isActing(step) })
  }
  for (const step of a.steps) {
    if (bIds.has(step.id)) continue
    changes.push({ kind: 'step-removed', id: step.id })
  }
  for (const step of a.steps) {
    const newer = bStepById.get(step.id)
    if (newer === undefined) continue
    const fields = stepFieldChanges(step, newer)
    if (fields.length > 0) changes.push({ kind: 'step-changed', id: step.id, fields })
  }

  // Moves. The kept sequence is common to both documents, so a kept step
  // never changes its order relative to the other kept steps: it was at most
  // pushed along by insertions or by other steps moving around it — not a
  // move. A shared step the subsequence DROPPED is genuinely displaced (if it
  // sat between the same kept steps in both versions, the subsequence would
  // have kept it), so it is reported as moved.
  const kept = new Set(commonStepIds(aOrder, bOrder))
  for (const [from, id] of aOrder.entries()) {
    const to = bOrder.indexOf(id)
    if (to === -1) continue; // renamed away: reported as step-removed
    if (kept.has(id)) continue
    changes.push({ kind: 'step-moved', id, from, to })
  }

  // Trigger. `catchUp` is deliberately absent from the field compare: both an
  // explicit change and a derived flip surface through `effectiveCatchUp`.
  const aTrigger = a.trigger
  const bTrigger = b.trigger
  if (aTrigger === undefined && bTrigger !== undefined) {
    changes.push({ kind: 'trigger-added' })
  } else if (aTrigger !== undefined && bTrigger === undefined) {
    changes.push({ kind: 'trigger-removed' })
  } else if (aTrigger !== undefined && bTrigger !== undefined) {
    const fields = fieldChanges(asRecord(aTrigger), asRecord(bTrigger), [
      'cron',
      'timezone',
      'lateRunDays',
      'lateRunHours',
      'earlyCheck',
    ])
    if (fields.length > 0) changes.push({ kind: 'trigger-changed', fields })
  }

  // Catch-up, through the derivation so a new time-relative input default
  // counts just like an explicit `trigger.catchUp` change.
  const aCatchUp = effectiveCatchUp(a)
  const bCatchUp = effectiveCatchUp(b)
  if (aCatchUp !== bCatchUp)
    changes.push({ kind: 'catch-up-changed', from: aCatchUp, to: bCatchUp })

  // Watch baseline (design decision 4 of add-watch-workflows): one record
  // whenever an approved version changes what the compare watches — its
  // source, the source extract's target or list/table mode, its key or its
  // report mode. The next check then starts a new baseline; the record stays
  // independent of the step-changed records, which keep the raw field
  // detail. Documents without a compare step on either side (a fetch
  // document, or a first watch conversion — its first check is a baseline
  // anyway) never reset anything.
  const aFingerprint = compareFingerprint(a)
  const bFingerprint = compareFingerprint(b)
  if (aFingerprint !== null && bFingerprint !== null && aFingerprint !== bFingerprint) {
    changes.push({ kind: 'baseline-reset' })
  }

  // Inputs, compared by name over the declaration (key) order.
  for (const name of Object.keys(b.inputs)) {
    if (!(name in a.inputs)) changes.push({ kind: 'input-added', name })
  }
  for (const name of Object.keys(a.inputs)) {
    if (!(name in b.inputs)) changes.push({ kind: 'input-removed', name })
  }
  for (const name of Object.keys(a.inputs)) {
    const older = a.inputs[name]
    const newer = b.inputs[name]
    if (older === undefined || newer === undefined) continue
    const fields = fieldChanges(asRecord(older), asRecord(newer), ['type', 'default', 'required', 'remember'])
    if (fields.length > 0) changes.push({ kind: 'input-changed', name, fields })
  }

  // Failure policy.
  const aFailure = a.onFailure
  const bFailure = b.onFailure
  if (aFailure === undefined && bFailure !== undefined) {
    changes.push({ kind: 'failure-added', after: bFailure })
  } else if (aFailure !== undefined && bFailure === undefined) {
    changes.push({ kind: 'failure-removed', before: aFailure })
  } else if (aFailure !== undefined && bFailure !== undefined) {
    const fields = fieldChanges(asRecord(aFailure), asRecord(bFailure), ['retry', 'then'])
    if (fields.length > 0) changes.push({ kind: 'failure-changed', fields })
  }

  // Standing answers (task 1.1 of add-readiness-check): added, removed or
  // changed per field — an answer flipping between stop and ask is exactly the
  // kind of change the approval screen must re-state.
  const aCases = a.cases
  const bCases = b.cases
  if (aCases === undefined && bCases !== undefined) {
    changes.push({ kind: 'cases-added', after: bCases })
  } else if (aCases !== undefined && bCases === undefined) {
    changes.push({ kind: 'cases-removed', before: aCases })
  } else if (aCases !== undefined && bCases !== undefined) {
    const fields = fieldChanges(asRecord(aCases), asRecord(bCases), ['item', 'nothingFound', 'several'])
    if (fields.length > 0) changes.push({ kind: 'cases-changed', fields })
  }

  // Risk order (design decision 3): site added → effect changed → new acting
  // step → trigger or catch-up change → everything else. `sort` is stable, so
  // each band keeps the natural generation order above (sites in declaration
  // order, steps in document order, then trigger, catch-up, inputs, failure,
  // cases).
  const riskBand = (change: WorkflowChange): number => {
    // Adding to a Google file is the one exception to "read-only": it leads (add-condition-paths-tabs-and-google-files).
    if (addsToGoogle(change)) return -1
    if (change.kind === 'site-added') return 0
    if (change.kind === 'step-changed' && change.fields.some((field) => field.field === 'effect')) {
      return 1
    }
    if (change.kind === 'step-added' && change.acting) return 2
    if (
      change.kind === 'trigger-added' ||
      change.kind === 'trigger-removed' ||
      change.kind === 'trigger-changed' ||
      change.kind === 'catch-up-changed'
    ) {
      return 3
    }
    return 4
  }
  return [...changes].sort((x, y) => riskBand(x) - riskBand(y))
}

/** A change that starts or newly adds rows to a Google file. */
function addsToGoogle(change: WorkflowChange): boolean {
  if (change.kind === 'step-added') return change.step.type === 'collect' && change.step.to !== undefined
  return change.kind === 'step-changed' && change.fields.some((field) => field.field === 'to' && field.after !== undefined && field.before === undefined)
}

/** Site additions, effect changes and additions to a Google file get the warning style (design decision 3). */
export function isWarningChange(change: WorkflowChange): boolean {
  return (
    addsToGoogle(change) ||
    change.kind === 'site-added' ||
    (change.kind === 'step-changed' && change.fields.some((field) => field.field === 'effect'))
  )
}
