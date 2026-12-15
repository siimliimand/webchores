import type { CatchUpPolicy, WorkflowDocument, WorkflowInput } from './schema'

/**
 * The catch-up policy (design decision 6 of add-offline-aware-scheduling):
 * what happens to the scheduled occurrences missed while the machine was off.
 * The policy is `each` (today's behaviour: every missed occurrence inside its
 * late-run window runs once, oldest first) or `latest` (only the newest runs;
 * the older ones end as `skipped-superseded`).
 *
 * Derived by default, so authors do not have to know the rule: an input whose
 * default changes with time would produce a DIFFERENT result for every missed
 * occurrence — re-running all of them is meaningful (`each`). With only fixed
 * values an older occurrence would produce the same result as the newest one,
 * so only the newest is worth running (`latest`). An explicit `catchUp` on the
 * trigger always wins over the derivation, and the derivation NEVER looks at
 * `idempotencyKey`: an input referenced only by the key has a fixed value and
 * must not force `each`.
 */

/**
 * Input default values whose meaning depends on WHEN a run happens, not only
 * on the document. Today that is exactly `previous_month` (month inputs only;
 * `resolveInputs` resolves it against the run's due time). A future
 * time-relative default must be taught to `resolveInputs` (`interpolate.ts`)
 * and `inputIssues` (`validate.ts`) AND registered here — one set, so the
 * derivation and the resolvers cannot drift apart.
 */
export const TIME_RELATIVE_DEFAULTS = ['previous_month'] as const

/**
 * True when the input's default is time-relative (its value depends on the
 * run's due time, e.g. `previous_month`), false for fixed values and for
 * inputs without a default.
 */
export function isTimeRelativeDefault(input: Pick<WorkflowInput, 'default'>): boolean {
  return (
    input.default !== undefined && (TIME_RELATIVE_DEFAULTS as readonly unknown[]).includes(input.default)
  )
}

/** True when any declared input is remembered between runs. */
export function hasRememberedInput(doc: Pick<WorkflowDocument, 'inputs'>): boolean {
  return Object.values(doc.inputs).some((input) => input.remember !== undefined)
}

/**
 * The workflow's effective catch-up policy: the explicit `trigger.catchUp`
 * when declared, otherwise `each` iff ANY declared input has a time-relative
 * default, else `latest`. A workflow without a schedule trigger never catches
 * up (nothing is ever missed), but the derivation stays a pure function of the
 * declared inputs and returns a stable value for it too — the extension's
 * approval screen states the policy before a schedule exists.
 */
export function effectiveCatchUp(doc: Pick<WorkflowDocument, 'trigger' | 'inputs'>): CatchUpPolicy {
  // A remembered input (add-workflow-memory) moves forward once per run, so
  // every missed occurrence would read the same page: catch up once, whatever
  // another input's default says. Validation refuses an explicit `each` here.
  if (hasRememberedInput(doc)) return 'latest'
  const declared = doc.trigger?.catchUp
  if (declared !== undefined) return declared
  return Object.values(doc.inputs).some(isTimeRelativeDefault) ? 'each' : 'latest'
}
