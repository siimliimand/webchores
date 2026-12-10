/**
 * Pre-run checks (task 3.8, delta requirement "Workflows the build cannot
 * execute are refused before they start").
 *
 * The document arrives pre-validated: `validateWorkflow` ran before the run
 * was queued (the one validator, design.md decision 3). These checks are the
 * run-time defence for things validation cannot know — namely whether THIS
 * build implements every step type, and whether the succeeded-keys set makes
 * this run a duplicate. Refusals name the offending step so the report can
 * point at the fix.
 *
 * Check order: refusals first (a document this build cannot execute is
 * refused even if its idempotency key already succeeded), then the
 * idempotency check. `skipped-duplicate` is NOT an error — it is a terminal
 * state: the run already succeeded with this key, so running it again would
 * duplicate an effect.
 */

import { STEP_TYPES } from '@bwa/workflow-schema'

/**
 * Every step type of the v1 vocabulary. Through add-watch-workflows (task
 * 2.2) the interpreter implements ALL of them — `compare` included — so the
 * engine-level gate "can this build execute it" is simply this list against
 * the registered executors (see `implementedStepTypes()` in `machine.ts`).
 * The list stays for FORWARD compatibility: a document from a newer schema
 * vocabulary meets a build whose executors (and this list) do not cover it.
 */
export const SUPPORTED_STEP_TYPES_V1: readonly string[] = STEP_TYPES

export const PRECHECK_CODES = {
  /** A schema-valid type this installed build does not implement (forward compatibility). */
  STEP_TYPE_REJECTED: 'STEP_TYPE_REJECTED',
  /** A step declares `effect: "write"`; v1 is read-only. */
  WRITE_STEP_REFUSED: 'WRITE_STEP_REFUSED',
  /** The document asks for `permissions.writes: true`. */
  WRITES_FORBIDDEN: 'WRITES_FORBIDDEN',
  /** A required input resolved to no value. */
  INPUT_REQUIRED: 'INPUT_REQUIRED',
} as const

export interface PrecheckRefusal {
  code: string
  stepId?: string
  message: string
}

export type PrecheckResult =
  | { kind: 'ok' }
  | { kind: 'skipped-duplicate'; idempotencyKey: string }
  | { kind: 'refused'; refusals: PrecheckRefusal[] }

export interface PrecheckOptions {
  /**
   * The step types THIS build can execute — pass `implementedStepTypes()`
   * from `machine.ts` (or a superset if a caller knows better). NOT the v1
   * vocabulary: the point is refusing types this installed build cannot run.
   */
  supportedStepTypes: readonly string[]
  /** Idempotency keys of runs that already succeeded on this device. */
  succeededKeys: ReadonlySet<string>
  resolvedInputs: Record<string, string>
  /** The workflow's resolved idempotency key, when it declares one. */
  idempotencyKey?: string
}

export function prechecks(doc: {
  permissions: { writes: unknown }
  inputs: Record<string, { required?: boolean }>
  steps: ReadonlyArray<{ id: string; type: string; effect?: string }>
}, opts: PrecheckOptions): PrecheckResult {
  const refusals: PrecheckRefusal[] = []

  // Step types this build cannot execute — refused before the first step.
  for (const step of doc.steps) {
    if (!opts.supportedStepTypes.includes(step.type)) {
      refusals.push({
        code: PRECHECK_CODES.STEP_TYPE_REJECTED,
        stepId: step.id,
        message: `Step "${step.id}" uses type "${step.type}", which this build does not implement; the run is refused instead of running partially.`,
      })
    }
  }

  // Read-only enforcement, naming the offending step.
  for (const step of doc.steps) {
    if (step.effect === 'write') {
      refusals.push({
        code: PRECHECK_CODES.WRITE_STEP_REFUSED,
        stepId: step.id,
        message: `Step "${step.id}" declares effect "write"; the version 1 interpreter refuses write steps at run time.`,
      })
    }
  }

  // Write permission asked for in the document (defence in depth: the
  // validator already rejects this before approval).
  if (doc.permissions.writes === true) {
    refusals.push({
      code: PRECHECK_CODES.WRITES_FORBIDDEN,
      message: 'The workflow declares permissions.writes: true; write access is not supported in version 1.',
    })
  }

  // Required inputs must have resolved values (resolveInputs guarantees this
  // upstream; re-checked here because inputs resolve again per occurrence).
  for (const [name, input] of Object.entries(doc.inputs)) {
    if (input.required === true && !(name in opts.resolvedInputs)) {
      refusals.push({
        code: PRECHECK_CODES.INPUT_REQUIRED,
        message: `Required input "${name}" has no resolved value for this run.`,
      })
    }
  }

  if (refusals.length > 0) return { kind: 'refused', refusals }

  // Idempotency: a key that already succeeded makes this run a duplicate —
  // a terminal state, not an error.
  if (opts.idempotencyKey !== undefined && opts.succeededKeys.has(opts.idempotencyKey)) {
    return { kind: 'skipped-duplicate', idempotencyKey: opts.idempotencyKey }
  }

  return { kind: 'ok' }
}
