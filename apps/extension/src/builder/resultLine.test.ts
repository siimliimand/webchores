/*
 * The one-line result formatter's tests (task 3.3, design decision 3):
 * action words + the draft's new promise ("Next time I'll check that …"),
 * never page content beyond the action's own declared expectations.
 */

import { describe, expect, test } from 'vitest'
import { formatResultLine } from './resultLine'

describe('formatResultLine', () => {
  test('the design-decision line: what ran, then the draft\'s new promise', () => {
    const line = formatResultLine(
      { kind: 'click', targetName: 'Reports', expect: { textVisible: 'Monthly reports' } },
      { url: 'https://portal.supplier.example/reports/monthly' },
    )
    expect(line).toBe("Clicked “Reports”. Next time — I'll check that “Monthly reports” appears.")
  })

  test('a navigate names the landing place without query or content', () => {
    const line = formatResultLine({ kind: 'navigate', targetName: null }, { url: 'https://x.example/a?secret=1' })
    expect(line).toContain('Now on x.example/a')
    expect(line).not.toContain('secret')
  })

  test('typed values stay out (the line carries no values)', () => {
    const line = formatResultLine({ kind: 'type', targetName: 'Month' }, { url: 'https://x.example/' })
    expect(line).toContain('Typed “Month”')
    expect(line).not.toMatch(/value/i)
  })

  test('an extract reports the count, never the value', () => {
    const line = formatResultLine({ kind: 'extract', targetName: 'Total' }, { extractedCount: 1 })
    expect(line).toContain('Read 1 value')
  })

  test('the expect fallback quotes the plain words when no structured field exists', () => {
    const line = formatResultLine({ kind: 'click', targetName: 'Search', expect: { text: 'results appear' } }, {})
    expect(line).toContain('results appear')
  })

  test('download and wait_for name their action', () => {
    expect(formatResultLine({ kind: 'download', targetName: 'Statement PDF' }, {})).toContain('Started the download')
    expect(formatResultLine({ kind: 'wait_for', targetName: null }, {})).toContain('Waited')
  })

  test('an unknown target drops the name cleanly', () => {
    const line = formatResultLine({ kind: 'click', targetName: null }, {})
    expect(line).toBe('Clicked')
  })
})
