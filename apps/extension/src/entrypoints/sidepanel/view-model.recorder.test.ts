/**
 * Recorder view-model tests (add-recorder tasks 2.1 / 4.x): the live
 * session row (including the dictated suspended wording), the
 * `recorderInspect` gating, the replay label, recordings list rows and the
 * replay-report rows. Plain Node — no DOM, no chrome.
 */

import { describe, expect, test } from 'vitest'
import type { RunState, StepLogEntry } from '@bwa/interpreter'
import type { RecorderSessionStatus, RecorderListRow, StatusSnapshot } from '../../lib/protocol'
import type { QueueEntry, RunRecord } from '../../lib/stores'
import {
  RECORDER_SUSPENDED_LABEL,
  isReplayRun,
  isRecorderInspectEnabled,
  toReplayReportRows,
  toRecorderSessionView,
  toRecordingRows,
} from './view-model'

const NOW = new Date('2026-03-01T12:00:00.000Z')

function snapshot(recorderSession: RecorderSessionStatus | null = null): StatusSnapshot {
  return {
    workflows: [],
    activeRun: null,
    signInRequests: [],
    waitingRuns: [],
    queuedRuns: [],
    held: false,
    lastRunPerWorkflow: {},
    awaySummary: null,
    recorderSession,
    badge: { text: null, color: null, title: null },
  }
}

describe('toRecorderSessionView', () => {
  test('a null session (idle) and a null snapshot read as idle', () => {
    expect(toRecorderSessionView(snapshot(null))).toBeNull()
    expect(toRecorderSessionView(null)).toBeNull()
  })

  test('a recording session renders name, origin, step count and the recording label', () => {
    const view = toRecorderSessionView(
      snapshot({
        workflowId: 'wf_portal',
        name: 'Monthly statement',
        origin: 'portal.supplier.example',
        startedAt: '2026-03-01T11:58:00.000Z',
        status: 'recording',
        stepCount: 4,
      }),
    )
    expect(view).not.toBeNull()
    expect(view).toMatchObject({
      workflowId: 'wf_portal',
      name: 'Monthly statement',
      origin: 'portal.supplier.example',
      stepCount: 4,
      suspended: false,
      statusLabel: 'Recording…',
    })
  })

  test('a suspended session carries the dictated paused wording', () => {
    const view = toRecorderSessionView(
      snapshot({
        workflowId: 'wf_portal',
        name: 'Monthly statement',
        origin: 'portal.supplier.example',
        startedAt: '2026-03-01T11:58:00.000Z',
        status: 'suspended-sign-in',
        stepCount: 2,
      }),
    )
    expect(view?.suspended).toBe(true)
    expect(view?.statusLabel).toBe(RECORDER_SUSPENDED_LABEL)
    expect(RECORDER_SUSPENDED_LABEL).toBe('Capture paused — the portal is showing a sign-in page')
  })
})

describe('isRecorderInspectEnabled', () => {
  test('enabled only when the recorderInspect flag is exactly true', () => {
    expect(isRecorderInspectEnabled({ recorderInspect: true })).toBe(true)
    expect(isRecorderInspectEnabled({})).toBe(false)
    expect(isRecorderInspectEnabled({ recorderInspect: false })).toBe(false)
    expect(isRecorderInspectEnabled(null)).toBe(false)
    expect(isRecorderInspectEnabled(undefined)).toBe(false)
  })
})

describe('isReplayRun (replay label)', () => {
  const runState = (replay?: true): RunState => ({
    runId: 'run-1',
    workflowId: 'wf_portal',
    occurrence: null,
    trigger: 'on-demand',
    status: 'succeeded',
    stepIndex: 1,
    vars: {},
    resolvedInputs: {},
    restartCount: 0,
    startedAtDueRef: '2026-03-01T12:00:00.000Z',
    log: [],
    ...(replay !== undefined ? { replay } : {}),
  })

  test('a run record whose state carries the additive replay flag is labelled', () => {
    const record: RunRecord = { runId: 'run-1', workflowId: 'wf_portal', state: runState(true), recordedAt: NOW.toISOString() }
    expect(isReplayRun(record)).toBe(true)
  })

  test('an ordinary run (queue entry without the flag) is not', () => {
    const record: RunRecord = { runId: 'run-1', workflowId: 'wf_portal', state: runState(), recordedAt: NOW.toISOString() }
    expect(isReplayRun(record)).toBe(false)
    const entry: QueueEntry = {
      runId: 'run-2',
      workflowId: 'wf_portal',
      version: 1,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: {},
      enqueuedAt: NOW.toISOString(),
    }
    expect(isReplayRun(entry)).toBe(false)
    expect(isReplayRun(undefined)).toBe(false)
  })

  test('a queue entry carrying the flag is labelled too', () => {
    const entry: QueueEntry & { replay?: true } = {
      runId: 'run-2',
      workflowId: 'wf_portal',
      version: 1,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: {},
      enqueuedAt: NOW.toISOString(),
      replay: true,
    }
    expect(isReplayRun(entry)).toBe(true)
  })
})

describe('toRecordingRows', () => {
  const row: RecorderListRow = {
    workflowId: 'wf_portal',
    name: 'Monthly statement',
    capturedAt: '2026-03-01T11:55:00.000Z',
    domains: ['portal.supplier.example'],
    stepCount: 4,
    signInSuspended: true,
    hasDraft: true,
    guided: false,
  }

  test('maps a row with relative captured time and every marker', () => {
    const rows = toRecordingRows([row], NOW)
    expect(rows).toEqual([
      {
        workflowId: 'wf_portal',
        name: 'Monthly statement',
        capturedAt: '2026-03-01T11:55:00.000Z',
        capturedLabel: '5 min ago',
        stepCount: 4,
        domains: ['portal.supplier.example'],
        signInSuspended: true,
        hasDraft: true,
    guided: false,
      },
    ])
  })

  test('rows sort newest capture first; an unparseable date sorts as the oldest', () => {
    const newer: RecorderListRow = { ...row, workflowId: 'wf_new', capturedAt: '2026-03-01T11:59:00.000Z' }
    const broken: RecorderListRow = { ...row, workflowId: 'wf_broken', capturedAt: 'nope' }
    const rows = toRecordingRows([row, broken, newer], NOW)
    expect(rows.map((r) => r.workflowId)).toEqual(['wf_new', 'wf_portal', 'wf_broken'])
  })

  test('an empty list yields no rows', () => {
    expect(toRecordingRows([], NOW)).toEqual([])
  })
})

describe('toReplayReportRows', () => {
  test('maps status, matched locator, checks and warnings from the step log', () => {
    const entry: StepLogEntry = {
      stepId: 'search',
      type: 'click',
      status: 'warned',
      locatorMatched: 'css=#search-button',
      checkResults: [
        { check: 'elementPresent', passed: true, expected: 'css=#search-button' },
        { check: 'textVisible', passed: false, expected: 'Results' },
      ],
      warnings: ['fallback locator "css=#search-button" matched'],
      startedAt: '2026-03-01T12:00:00.000Z',
      endedAt: '2026-03-01T12:00:01.000Z',
    }
    const rows = toReplayReportRows([entry])
    expect(rows).toEqual([
      {
        stepId: 'search',
        status: 'warned',
        locatorMatched: 'css=#search-button',
        checks: [
          { check: 'elementPresent', passed: true, expected: 'css=#search-button' },
          { check: 'textVisible', passed: false, expected: 'Results' },
        ],
        warnings: ['fallback locator "css=#search-button" matched'],
      },
    ])
  })

  test('absent locator/checks/warnings read as null/empty (never undefined)', () => {
    const bare: StepLogEntry = {
      stepId: 'open',
      type: 'navigate',
      status: 'passed',
      startedAt: '2026-03-01T12:00:00.000Z',
      endedAt: '2026-03-01T12:00:00.500Z',
    }
    expect(toReplayReportRows([bare])).toEqual([
      { stepId: 'open', status: 'passed', locatorMatched: null, checks: [], warnings: [] },
    ])
    expect(toReplayReportRows([])).toEqual([])
  })
})
