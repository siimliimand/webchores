/*
 * The done gate's tests (task 3.5; teaching-loop spec "A session ends only
 * when its goal checks pass"): download evidence, extracted-value evidence,
 * and the honest refusal when the session declared neither.
 */

import { describe, expect, test } from 'vitest'
import { goalChecks } from './goalChecks'
import type { GoalLogStep } from './goalChecks'

function step(overrides: Partial<GoalLogStep> = {}): GoalLogStep {
  return { type: 'click', ...overrides }
}

describe('goalChecks — download jobs', () => {
  test('a download step in the log passes', () => {
    const result = goalChecks([step({ type: 'click' }), step({ type: 'download' })], { kind: 'download' })
    expect(result.passed).toBe(true)
    expect(result.failedChecks).toHaveLength(0)
  })

  test('no download step names the missing download (spec scenario: premature done)', () => {
    const result = goalChecks([step({ type: 'click' }), step({ type: 'type', set: undefined })], { kind: 'download' })
    expect(result.passed).toBe(false)
    expect(result.failedChecks.join(' ')).toContain('no file is downloaded')
  })

  test('a declared mime mismatch names both types', () => {
    const result = goalChecks(
      [step({ type: 'download', expectMime: 'text/csv' })],
      { kind: 'download', mime: 'application/pdf' },
    )
    expect(result.passed).toBe(false)
    expect(result.failedChecks.join(' ')).toContain('text/csv')
    expect(result.failedChecks.join(' ')).toContain('application/pdf')
  })

  test('the LAST download is the item (recorder prefill convention)', () => {
    const result = goalChecks(
      [step({ type: 'download', expectMime: 'text/csv' }), step({ type: 'download', expectMime: 'application/pdf' })],
      { kind: 'download', mime: 'application/pdf' },
    )
    expect(result.passed).toBe(true)
  })
})

describe('goalChecks — extract jobs', () => {
  test('every declared extraction name must have a confirmed extract step', () => {
    const result = goalChecks(
      [step({ type: 'extract', set: 'invoice_url' }), step({ type: 'extract', set: 'total' })],
      { kind: 'extract', names: ['invoice_url', 'total'] },
    )
    expect(result.passed).toBe(true)
  })

  test('a missing name names it', () => {
    const result = goalChecks([step({ type: 'extract', set: 'invoice_url' })], { kind: 'extract', names: ['invoice_url', 'total'] })
    expect(result.passed).toBe(false)
    expect(result.failedChecks.join(' ')).toContain('"total"')
  })

  test('a declared empty names list is an honest fail, not a pass', () => {
    const result = goalChecks([step({ type: 'extract', set: 'x' })], { kind: 'extract', names: [] })
    expect(result.passed).toBe(false)
    expect(result.failedChecks.join(' ')).toContain('declared no extracted value names')
  })
})

describe('goalChecks — nothing declared', () => {
  test('a done claim with no goal evidence is refused', () => {
    const result = goalChecks([step({ type: 'click' })], { kind: 'none' })
    expect(result.passed).toBe(false)
    expect(result.failedChecks.join(' ')).toContain('neither a download nor an extracted value')
  })
})
