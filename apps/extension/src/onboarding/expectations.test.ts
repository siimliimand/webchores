/**
 * The sign-in expectation's frequency choice (task 2.2 of add-onboarding,
 * design decision 3): pinned with a fixed clock and UTC crons — subweekly
 * for anything firing at least weekly (the LABEL is "daily or weekly", so
 * an exactly-weekly cron qualifies), monthly for wider gaps — and the bank
 * line ALWAYS last (the site type is never guessed).
 */

import { describe, expect, test } from 'vitest'
import { validateWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import { onboardingCopy } from './copy'
import { signInExpectationLines } from './expectations'

/** A fixed Sunday afternoon (UTC) — every frequency choice runs against it. */
const NOW = new Date('2026-03-01T12:00:00.000Z')

function docWithCron(cron: string): WorkflowDocument {
  const doc: WorkflowDocument = {
    id: 'wf_expectations',
    schema: '1.0',
    version: 1,
    name: 'Fetch the statements',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 'open', type: 'navigate', url: 'https://portal.supplier.example/list', expect: { textVisible: 'Statements' } },
    ],
    trigger: { type: 'schedule', cron, timezone: 'UTC' },
  }
  // The fixtures must stay schema-valid: an invalid cron would make the
  // frequency claims vacuous (occurrences come from croner at call time).
  expect(validateWorkflow(doc).ok).toBe(true)
  return doc
}

describe('signInExpectationLines', () => {
  test('a daily cron gets the subweekly line + the bank line', () => {
    expect(signInExpectationLines(docWithCron('0 8 * * *'), NOW)).toEqual([
      onboardingCopy.expectations.subweekly,
      onboardingCopy.expectations.bank,
    ])
  })

  test('a weekly cron is still subweekly (the label is "daily or weekly"; the gap is exactly 7 days)', () => {
    // NOW is a Sunday — the next two Mondays (Mar 2, Mar 9) are exactly
    // 7 days apart, inside the ≤-7-days rule.
    expect(signInExpectationLines(docWithCron('0 8 * * 1'), NOW)[0]).toBe(onboardingCopy.expectations.subweekly)
  })

  test('a different daily hour is subweekly too', () => {
    expect(signInExpectationLines(docWithCron('30 7 * * *'), NOW)[0]).toBe(onboardingCopy.expectations.subweekly)
  })

  test('an every-2-days cron is subweekly', () => {
    expect(signInExpectationLines(docWithCron('0 8 */2 * *'), NOW)[0]).toBe(onboardingCopy.expectations.subweekly)
  })

  test('a monthly cron gets the monthly line + the bank line', () => {
    expect(signInExpectationLines(docWithCron('0 8 1 * *'), NOW)).toEqual([
      onboardingCopy.expectations.monthly,
      onboardingCopy.expectations.bank,
    ])
  })

  test('a twice-a-month cron is monthly (the ~14-day gap is wider than a week)', () => {
    // Mar 15 → Apr 1 is 17 days at this clock — outside the 7-day rule.
    expect(signInExpectationLines(docWithCron('0 8 1,15 * *'), NOW)[0]).toBe(onboardingCopy.expectations.monthly)
  })

  test('every scheduled case ends with the bank line', () => {
    for (const cron of ['0 8 * * *', '0 8 * * 1', '30 7 * * *', '0 8 */2 * *', '0 8 1 * *', '0 8 1,15 * *']) {
      const lines = signInExpectationLines(docWithCron(cron), NOW)
      expect(lines[lines.length - 1]).toBe(onboardingCopy.expectations.bank)
    }
  })

  test('a trigger-less document has no expectation lines', () => {
    expect(signInExpectationLines({ ...docWithCron('0 8 * * *'), trigger: undefined }, NOW)).toEqual([])
  })

  test('an unsatisfiable trigger states only the bank line (no frequency to speak of)', () => {
    // February 31st never exists — croner finds no next occurrence at all.
    expect(signInExpectationLines(docWithCron('0 8 31 2 *'), NOW)).toEqual([onboardingCopy.expectations.bank])
  })
})
