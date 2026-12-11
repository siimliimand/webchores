/**
 * The done gate (add-guided-builder task 3.5; teaching-loop spec "A session
 * ends only when its goal checks pass"): a `done` claim is accepted ONLY
 * when the session's goal checks pass over the CONFIRMED step log —
 *
 * - a DOWNLOAD job: the log contains a download step (the file evidence the
 *   cold replay will verify for real through the download hooks); the
 *   expected MIME type passes when the last download declared one and the
 *   draft's expect carries it;
 * - an EXTRACT job: every declared extraction name has a confirmed extract
 *   step that set it (the values themselves are device-side page data and
 *   are never named here — presence is the check, exactly the readiness
 *   list's "extracted values present" evidence);
 * - otherwise ('none'): the session never declared either evidence, so a
 *   done claim is refused — the model must build the step that produces the
 *   goal's result first.
 *
 * PURE: `(log, declaredExpect) => { passed, failedChecks }`; the failed
 * checks feed `buildDoneRefusedTurn` verbatim.
 */

import type { BuilderGoalExpect } from './store'

/** The confirmed-log summary the gate reads (the persisted log's step subset). */
export interface GoalLogStep {
  type: string
  /** An extract step's declared variable name, when it set one. */
  set?: string
  /** The draft expectation the step carries (mime for downloads). */
  expectMime?: string
}

export interface GoalCheckResult {
  passed: boolean
  /** Each failed check in plain words — `buildDoneRefusedTurn` names them. */
  failedChecks: string[]
}

/** Evaluates the goal checks over the confirmed log (task 3.5). */
export function goalChecks(log: ReadonlyArray<GoalLogStep>, declared: BuilderGoalExpect): GoalCheckResult {
  switch (declared.kind) {
    case 'download': {
      const downloads = log.filter((step) => step.type === 'download')
      if (downloads.length === 0) {
        return {
          passed: false,
          failedChecks: ['no file is downloaded anywhere in the session — the workflow never downloads anything'],
        }
      }
      const last = downloads.at(-1)
      if (declared.mime !== undefined && last?.expectMime !== undefined && last.expectMime !== declared.mime) {
        return {
          passed: false,
          failedChecks: [
            `the last download step declares type ${JSON.stringify(last.expectMime)} where the goal expects ${JSON.stringify(declared.mime)}`,
          ],
        }
      }
      return { passed: true, failedChecks: [] }
    }
    case 'extract': {
      const failed: string[] = []
      const setNames = new Set(log.filter((step) => step.type === 'extract' && step.set !== undefined).map((step) => step.set as string))
      for (const name of declared.names) {
        if (!setNames.has(name)) failed.push(`no step extracts the value "${name}"`)
      }
      if (declared.names.length === 0) {
        failed.push('the session declared no extracted value names to check')
      }
      return failed.length === 0 ? { passed: true, failedChecks: [] } : { passed: false, failedChecks: failed }
    }
    case 'none':
      return {
        passed: false,
        failedChecks: [
          'the session produced neither a download nor an extracted value — the goal checks have nothing to accept done on',
        ],
      }
  }
}
