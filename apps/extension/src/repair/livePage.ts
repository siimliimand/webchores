/**
 * The repair live-page port (add-repair-flow task 3.1): `canSelfApply`'s
 * `RepairLivePage` adapter over the automation tab's PageSession.
 *
 * Design decision 3: the self-apply gate is mechanical, and its ONLY
 * side effects go through this adapter —
 * - `resolveTarget` is a `read-page`-style READ through the session the
 *   waiting run kept open: the adapter's ranked-locator resolution reports
 *   which locator matched, how many visible elements it saw
 *   (`matchCount`), the `within` scope outcome, and the matched element's
 *   computed role + accessible name (`matchedRole`/`matchedName`,
 *   add-repair-flow task 1.1). Several matches → `'ambiguous'`; the
 *   inpage `ResolveOk` carries the identity only when BOTH halves were
 *   computable, so a missing half cannot claim a match.
 * - `checkExpectReadonly` evaluates the step's declared `expect` through
 *   the session's observer `waitFor` machinery — the SAME checks
 *   (`textVisible`, `fieldEquals`, `elementPresent`) the interpreter's
 *   executors run, but read-only with a SHORT deadline and never recorded
 *   into a run log: this is the dry check, not a run.
 *
 * Values that carry placeholders are interpolated against the FAILED run's
 * resolved inputs (the same values the run executed with); an
 * unresolvable placeholder fails the check honestly instead of guessing.
 */

import { PlaceholderResolutionError, interpolate, type Expectations } from '@bwa/workflow-schema'
import type { PageSession } from '@bwa/interpreter'
import type { RepairLivePage } from '@bwa/drafting'

/** The dry check's budget (short by design — a live page answers an observer wait fast). */
export const REPAIR_DRY_CHECK_MS = 3_000

export interface RepairLivePageOptions {
  /** The failed run's resolved inputs, for `expect` placeholder interpolation. */
  resolvedInputs?: Record<string, string>
  /** Injectable clock (tests drive the deadline). */
  now?: () => Date
  /** The dry check's budget in ms (default {@link REPAIR_DRY_CHECK_MS}). */
  deadlineMs?: number
}

/**
 * Interpolates one `expect` value, mapping an unresolvable placeholder to a
 * failed check (`null`) rather than a throw — a dry check reports, never
 * breaks.
 */
function interpolateOrLose(value: string, values: Record<string, string>): string | null {
  try {
    return interpolate(value, values)
  } catch (error) {
    if (error instanceof PlaceholderResolutionError) return null
    throw error
  }
}

/**
 * Builds the live port over one open PageSession (the waiting run's tab —
 * the host keeps it registered while the run waits, so the page under
 * repair is the page being checked).
 */
export function createRepairLivePage(session: PageSession, opts: RepairLivePageOptions = {}): RepairLivePage {
  const values = opts.resolvedInputs ?? {}
  const now = opts.now ?? (() => new Date())
  const deadline = (): Date => new Date(now().getTime() + (opts.deadlineMs ?? REPAIR_DRY_CHECK_MS))

  return {
    async resolveTarget(locators, within) {
      const read = await session.read({
        locators: [...locators],
        ...(within !== undefined && typeof within === 'object' ? { within: within as { role: string; containsText: string } } : {}),
      })
      // The `within` scope itself failed: the container moved (ambiguous) or
      // is gone (not-found) — both mean the target cannot be proven unique.
      if (read.scope !== undefined) {
        return read.scope.kind === 'ambiguous' ? { found: 'ambiguous', count: read.scope.count } : { found: false }
      }
      if (!read.matched) return { found: false }
      // Uniqueness: the engine's own policy is "stop at the FIRST locator
      // with any visible match, report the count" — more than one visible
      // element answering the new locator is the ambiguity the gate refuses.
      if (read.matchCount !== undefined && read.matchCount > 1) {
        return { found: 'ambiguous', count: read.matchCount }
      }
      if (read.matchedRole === undefined || read.matchedName === undefined) {
        // The adapter could not compute the identity — the gate cannot
        // compare it with the old target's, so this is honestly "not proven".
        return { found: false }
      }
      return { found: true, role: read.matchedRole, name: read.matchedName }
    },

    async checkExpectReadonly(step) {
      // Read generically across the step union (only page steps declare an
      // `expect`; the download/save_page file checks are NOT dry-checked —
      // the same rule the machine's `checkExpectations` applies).
      const expect: Expectations | undefined = (step as { expect?: Expectations } | null | undefined)?.expect
      if (expect === undefined) return true // nothing declared: the dry check is vacuous
      if (expect.textVisible !== undefined) {
        const text = interpolateOrLose(expect.textVisible, values)
        if (text === null) return false
        const outcome = await session.waitFor({ textVisible: text }, deadline())
        if (!outcome.met) return false
      }
      if (expect.fieldEquals !== undefined) {
        const expected = interpolateOrLose(expect.fieldEquals, values)
        if (expected === null) return false
        const outcome = await session.waitFor({ fieldEquals: expected }, deadline())
        if (!outcome.met) return false
      }
      if (expect.elementPresent !== undefined) {
        const locator = interpolateOrLose(expect.elementPresent, values)
        if (locator === null) return false
        const outcome = await session.waitFor({ elementPresent: locator }, deadline())
        if (!outcome.met) return false
      }
      return true
    },
  }
}
