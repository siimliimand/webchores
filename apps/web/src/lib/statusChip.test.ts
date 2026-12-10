/**
 * Status-chip mapping tests: the seven pinned run statuses → colour tone and
 * label, plus unknown statuses staying visible verbatim.
 */

import { describe, expect, test } from 'vitest'
import { autonomyLevelView, deviceStatusView, runStatusView } from './statusChip'

describe('runStatusView', () => {
  test('succeeded is the only green state', () => {
    expect(runStatusView('succeeded')).toEqual({ label: 'Succeeded', tone: 'ok' })
  })

  test('failed-and-notified and expired-missed are red', () => {
    expect(runStatusView('failed-and-notified').tone).toBe('bad')
    expect(runStatusView('expired-missed').tone).toBe('bad')
    expect(runStatusView('failed-and-notified').label).toBe('Failed (notified)')
    expect(runStatusView('expired-missed').label).toBe('Missed')
  })

  test('the two waiting states are amber, worded as waiting', () => {
    expect(runStatusView('sign-in-requested')).toEqual({ label: 'Waiting: sign-in', tone: 'wait' })
    expect(runStatusView('ask-human')).toEqual({ label: 'Waiting: question', tone: 'wait' })
  })

  test('skipped-duplicate and stopped-by-user are grey', () => {
    expect(runStatusView('skipped-duplicate').tone).toBe('neutral')
    expect(runStatusView('stopped-by-user').tone).toBe('neutral')
  })

  test('skipped-superseded is grey like skipped-duplicate, but worded distinctly', () => {
    // Not a reuse of the duplicate label — the reports must not call a
    // deliberate skip a duplicate (run-observability spec).
    expect(runStatusView('skipped-superseded')).toEqual({ label: 'Superseded', tone: 'neutral' })
  })

  test('awaiting-device is amber (waiting for an offline computer)', () => {
    expect(runStatusView('awaiting-device')).toEqual({ label: 'Awaiting device', tone: 'wait' })
  })

  test('unknown statuses stay visible verbatim, never silently mapped', () => {
    const view = runStatusView('some-future-status')
    expect(view).toEqual({ label: 'some-future-status', tone: 'neutral' })
  })
})

describe('deviceStatusView', () => {
  test('active green, removed grey, unknown verbatim', () => {
    expect(deviceStatusView('active')).toEqual({ label: 'Active', tone: 'ok' })
    expect(deviceStatusView('removed')).toEqual({ label: 'Removed', tone: 'neutral' })
    expect(deviceStatusView('?')).toEqual({ label: '?', tone: 'neutral' })
  })
})

describe('autonomyLevelView', () => {
  test('the three read-only rungs map to their labels; the earned rungs are green', () => {
    expect(autonomyLevelView(0)).toEqual({ label: 'Draft', tone: 'neutral' })
    expect(autonomyLevelView(2)).toEqual({ label: 'Automatic', tone: 'ok' })
    expect(autonomyLevelView(3)).toEqual({ label: 'Quiet', tone: 'ok' })
  })

  test('unseen levels stay visible as their number, never silently mapped (1 is write-workflow territory)', () => {
    expect(autonomyLevelView(1)).toEqual({ label: '1', tone: 'neutral' })
    expect(autonomyLevelView(9)).toEqual({ label: '9', tone: 'neutral' })
  })
})
