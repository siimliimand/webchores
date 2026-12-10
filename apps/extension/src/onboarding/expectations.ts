/**
 * The schedule view's sign-in expectation (task 2.2 of add-onboarding,
 * design decision 3): the frequency line is chosen by trigger frequency
 * ONLY — a trigger that fires more than once a week gets the "daily or
 * weekly" hands-free line, anything rarer the "sign in once" line — and the
 * bank line is ALWAYS appended, because the extension does not guess the
 * site type.
 *
 * "More than once a week" is measured on the SCHEDULE, not the calendar
 * word: the gap between the next two occurrences is at most 7 days →
 * subweekly (so a weekly cron qualifies — its label is "daily or weekly");
 * a wider gap (monthly and rarer) gets the monthly line. Occurrences come
 * from the schema package's `nextOccurrence`, so DST/timezone handling is
 * the one shared implementation. An unsatisfiable trigger (croner finds no
 * next occurrence at all) has no frequency to speak of — the bank line
 * alone.
 *
 * PURE given `now`: the parameter exists so vitest pins the frequency
 * choice against a fixed clock; production callers omit it (the next
 * occurrence from "now" is what the user is about to experience).
 */

import { nextOccurrence, type WorkflowDocument } from '@bwa/workflow-schema'
import { onboardingCopy } from './copy'

const MS_PER_DAY = 24 * 60 * 60 * 1000
/** "More than once a week" = the next two occurrences are at most 7 days apart. */
const SUBWEEKLY_MAX_GAP_MS = 7 * MS_PER_DAY

export function signInExpectationLines(doc: WorkflowDocument, now: Date = new Date()): string[] {
  const trigger = doc.trigger
  if (trigger === undefined) return []
  const first = nextOccurrence(trigger, doc.id, now)
  if (first === null) return [onboardingCopy.expectations.bank]
  const second = nextOccurrence(trigger, doc.id, first.dueTime)
  const frequencyLine =
    second !== null && second.dueTime.getTime() - first.dueTime.getTime() <= SUBWEEKLY_MAX_GAP_MS
      ? onboardingCopy.expectations.subweekly
      : onboardingCopy.expectations.monthly
  return [frequencyLine, onboardingCopy.expectations.bank]
}
