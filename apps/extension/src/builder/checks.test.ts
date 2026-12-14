/*
 * The per-step checks' tests (task 3.3, design decision 3): expected-result
 * evaluation over CheckResults, the unique-locator judgement, and the
 * open-effect-question leg — each with its plain-word note.
 */

import { describe, expect, test } from 'vitest'
import { allChecksPass, evaluateStepChecks, expectedResultMet, locatorUniquelyMatches } from './checks'

describe('expectedResultMet', () => {
  test('every declared check must pass', () => {
    expect(
      expectedResultMet([
        { check: 'textVisible', passed: true, expected: 'Monthly reports' },
        { check: 'elementPresent', passed: true, expected: 'css=h1' },
      ]),
    ).toBe(true)
    expect(
      expectedResultMet([
        { check: 'textVisible', passed: true, expected: 'Monthly reports' },
        { check: 'elementPresent', passed: false, expected: 'css=h1' },
      ]),
    ).toBe(false)
  })

  test('no declared checks is not a failure (the user confirms)', () => {
    expect(expectedResultMet([])).toBe(true)
  })
})

describe('locatorUniquelyMatches (check 2)', () => {
  test('one candidate matching exactly one element passes', () => {
    expect(locatorUniquelyMatches([{ matches: 3 }, { matches: 1 }])).toBe(true)
    expect(locatorUniquelyMatches([{ matches: 1 }])).toBe(true)
  })
  test('candidates matching zero or several elements fail', () => {
    expect(locatorUniquelyMatches([{ matches: 3 }, { matches: 2 }])).toBe(false)
    expect(locatorUniquelyMatches([{ matches: 0 }])).toBe(false)
    expect(locatorUniquelyMatches([])).toBe(false)
  })
})

describe('evaluateStepChecks', () => {
  test('all three pass with no notes', () => {
    const checks = evaluateStepChecks({
      checkResults: [{ check: 'textVisible', passed: true, expected: 'Monthly reports' }],
      locators: [{ locator: 'role=link[name="Reports"]', matches: 1 }],
      effectQuestionOpen: false,
    })
    expect(checks.expectedMet).toBe(true)
    expect(checks.locatorUnique).toBe(true)
    expect(checks.noOpenEffectQuestion).toBe(true)
    expect(checks.notes).toHaveLength(0)
    expect(allChecksPass(checks)).toBe(true)
  })

  test('a failed expect check names the check (spec scenario: expected heading missing)', () => {
    const checks = evaluateStepChecks({
      checkResults: [{ check: 'textVisible', passed: false, expected: 'Monthly reports' }],
      locators: [{ locator: 'css=a.primary', matches: 1 }],
      effectQuestionOpen: false,
    })
    expect(checks.expectedMet).toBe(false)
    expect(checks.notes.join(' ')).toContain('textVisible')
    expect(checks.notes.join(' ')).toContain('Monthly reports')
    expect(allChecksPass(checks)).toBe(false)
  })

  test('a non-unique target names the match counts', () => {
    const checks = evaluateStepChecks({
      checkResults: [{ check: 'elementPresent', passed: true }],
      locators: [{ locator: 'css=button', matches: 3 }],
      effectQuestionOpen: false,
    })
    expect(checks.locatorUnique).toBe(false)
    expect(checks.notes.join(' ')).toContain('3')
    expect(allChecksPass(checks)).toBe(false)
  })

  test('no declared expect produces the honest note but does not block', () => {
    const checks = evaluateStepChecks({
      checkResults: [],
      locators: [{ locator: 'css=body', matches: 1 }],
      effectQuestionOpen: false,
    })
    expect(checks.expectedMet).toBe(true)
    expect(checks.notes.join(' ')).toContain('no automatic check')
    expect(allChecksPass(checks)).toBe(true)
  })

  test('an open effect question is the third leg (decision 2 → 3 interplay)', () => {
    const checks = evaluateStepChecks({
      checkResults: [{ check: 'elementPresent', passed: true }],
      locators: [{ locator: 'css=a.primary', matches: 1 }],
      effectQuestionOpen: true,
    })
    expect(checks.noOpenEffectQuestion).toBe(false)
    expect(allChecksPass(checks)).toBe(false)
  })
})
