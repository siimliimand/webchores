/**
 * Watchdog tests (task 4.9): alarm naming/parsing, the 30-second-granularity
 * margin (decision 6), and arm/clear behaviour against the fake alarms.
 */

import { describe, expect, test } from 'vitest'
import { FakeAlarms } from './fakes'
import { WATCHDOG_MARGIN_MS, armStepDeadline, clearStepDeadline, parseStepAlarmName, stepAlarmName } from './watchdog'

describe('alarm naming', () => {
  test('names and parses round-trip; foreign names parse to null', () => {
    expect(stepAlarmName('run-abc', 's1')).toBe('step:run-abc:s1')
    expect(parseStepAlarmName('step:run-abc:s1')).toEqual({ runId: 'run-abc', stepId: 's1' })
    expect(parseStepAlarmName('step:run-abc:')).toEqual({ runId: 'run-abc', stepId: '' })
    expect(parseStepAlarmName('rebuild-schedules')).toBeNull()
    expect(parseStepAlarmName('step:no-step-id')).toBeNull()
    expect(parseStepAlarmName('')).toBeNull()
  })
})

describe('arming', () => {
  test('the deadline is the step limit PLUS the 30-second alarms margin', () => {
    const alarms = new FakeAlarms()
    const before = Date.now()
    armStepDeadline(alarms, 'run-1', 's1', 15_000)
    const armed = alarms.when('run-1', 's1')
    expect(armed).toBeDefined()
    expect(armed as number).toBeGreaterThanOrEqual(before + 15_000 + WATCHDOG_MARGIN_MS)
    expect(alarms.created.get('step:run-1:s1')?.when).toBe(armed)
  })

  test('short limits never arm below the 30-second alarms granularity', () => {
    const alarms = new FakeAlarms()
    const before = Date.now()
    armStepDeadline(alarms, 'run-1', 's1', 0)
    expect(alarms.when('run-1', 's1')).toBeGreaterThanOrEqual(before + WATCHDOG_MARGIN_MS)
  })

  test('clearStepDeadline removes exactly the run/step alarm', async () => {
    const alarms = new FakeAlarms()
    armStepDeadline(alarms, 'run-1', 's1', 15_000)
    armStepDeadline(alarms, 'run-1', 's2', 15_000)

    expect(await clearStepDeadline(alarms, 'run-1', 's1')).toBe(true)
    expect(alarms.cleared).toEqual(['step:run-1:s1'])
    expect(alarms.when('run-1', 's1')).toBeUndefined()
    expect(alarms.when('run-1', 's2')).toBeDefined() // untouched
    expect(await clearStepDeadline(alarms, 'run-1', 's1')).toBe(false) // already gone
  })
})
