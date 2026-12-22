/**
 * The per-step checks (add-guided-builder task 3.3, design decision 3): after
 * a step ran, the EXTENSION checks — never the model — that
 *
 * 1. the expected result is met   (the one-step run's CheckResults, decided
 *    exactly like the self-test's `expects` check in host/selfTest.ts: every
 *    declared check passed; a step that never produced results fails);
 * 2. the target was found again by locators UNIQUELY (at least one candidate
 *    whose capture-time match count is exactly 1 — the same "matched only the
 *    acted-on element" judgement the recorder's screenshot gate applies,
 *    `isStructureAmbiguous` inverted; a declared container scope keeps the
 *    count honest because the candidates were computed against the element's
 *    own document);
 * 3. no effect question is open   (the data-sent hold decides this — the
 *    service passes the flag; this module only judges).
 *
 * PURE: everything arrives as plain data (the run's check results, the
 * candidate list, the flags), so vitest pins every judgement in plain Node.
 */

/** Inputs of one step's automatic checks (all plain data). */
export interface StepCheckInput {
  /** The one-step run's expect checks (check/passed/expected). Empty when the run produced none. */
  checkResults: ReadonlyArray<{ check: string; passed: boolean; expected?: string }>
  /** The element's ranked locator candidates with their capture-time match counts. */
  locators: ReadonlyArray<{ locator: string; matches: number }>
  /** True when an effect question is still unanswered for this step. */
  effectQuestionOpen: boolean
}

export interface StepChecks {
  expectedMet: boolean
  locatorUnique: boolean
  noOpenEffectQuestion: boolean
  /** Per-check detail lines in the extension's own words (shown + sent to the model). */
  notes: string[]
}

/**
 * The single judgement `locatorUnique` applies: at least one candidate
 * matched EXACTLY ONE element at capture time — "found again by locators
 * uniquely". Zero candidates, or candidates that all match 0 or several
 * elements, fail. (A declared container scope narrows what "one" means and
 * the frame already counted against the element's own document.)
 */
export function locatorUniquelyMatches(locators: ReadonlyArray<{ matches: number }>): boolean {
  return locators.some((candidate) => candidate.matches === 1)
}

/**
 * True when every declared expect check passed. A step with NO automatic
 * check (the model described the result only in words) is not a failure:
 * the user's own confirmation is the check (owner decision 2026-12-14 — a
 * blocked first step left no way forward).
 */
export function expectedResultMet(checkResults: ReadonlyArray<{ check: string; passed: boolean; expected?: string }>): boolean {
  return checkResults.every((result) => result.passed)
}

/** Opening each item must lead somewhere: a click that did nothing would leave every later step on the list. */
export const ITEM_OPENED_CHECK = 'itemOpened'
const ITEM_NOT_OPENED_NOTE =
  'The page is still at the same address, so the item was probably not opened. Point at its title or link instead. If the item did open on this page, keep the step.'

/** Runs the three checks and names each failure in plain words. */
export function evaluateStepChecks(input: StepCheckInput): StepChecks {
  const notes: string[] = []
  const expectedMet = expectedResultMet(input.checkResults)
  if (input.checkResults.length === 0) {
    notes.push('There is no automatic check for this step — confirm only if the page now shows what you expected.')
  } else {
    for (const result of input.checkResults) {
      if (result.check === ITEM_OPENED_CHECK) {
        if (!result.passed) notes.push(ITEM_NOT_OPENED_NOTE)
      } else if (!result.passed) {
        notes.push(
          `The expected-result check "${result.check}" failed${result.expected !== undefined ? ` (expected ${JSON.stringify(result.expected)})` : ''}.`,
        )
      }
    }
  }

  const locatorUnique = locatorUniquelyMatches(input.locators)
  if (!locatorUnique) {
    const counts = input.locators.map((candidate) => candidate.matches)
    notes.push(
      counts.length === 0
        ? 'No locator candidate exists for the target — it cannot be found again.'
        : `No locator candidate matches only the acted-on element (match counts: ${counts.join(', ')}).`,
    )
  }

  const noOpenEffectQuestion = !input.effectQuestionOpen
  if (input.effectQuestionOpen) {
    notes.push('The effect question (did this change anything on the site?) is still open.')
  }

  return { expectedMet, locatorUnique, noOpenEffectQuestion, notes }
}

/** True when ALL three checks pass — only then does the panel ask confirm/reject. */
export function allChecksPass(checks: Pick<StepChecks, 'expectedMet' | 'locatorUnique' | 'noOpenEffectQuestion'>): boolean {
  return checks.expectedMet && checks.locatorUnique && checks.noOpenEffectQuestion
}
