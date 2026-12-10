import { describe, expect, test } from 'vitest'
import {
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  TRANSITIONS,
  WAITING_RUN_STATUSES,
  canTransition,
  createRunState,
  isTerminal,
  isWaiting,
  type RunStatus,
} from './runState'
import { expectJsonRoundTrip } from './testSupport'

describe('status sets', () => {
  test('terminal statuses are exactly the six contractual ones', () => {
    expect(TERMINAL_RUN_STATUSES).toEqual([
      'succeeded',
      'failed-and-notified',
      'expired-missed',
      'skipped-duplicate',
      'skipped-superseded',
      'stopped-by-user',
    ])
  })

  test('waiting statuses are exactly sign-in-requested and ask-human', () => {
    expect(WAITING_RUN_STATUSES).toEqual(['sign-in-requested', 'ask-human'])
  })

  test('isTerminal agrees with the terminal set for every status', () => {
    for (const status of RUN_STATUSES) {
      expect(isTerminal(status)).toBe((TERMINAL_RUN_STATUSES as readonly string[]).includes(status))
    }
  })

  test('isWaiting agrees with the waiting set for every status', () => {
    for (const status of RUN_STATUSES) {
      expect(isWaiting(status)).toBe((WAITING_RUN_STATUSES as readonly string[]).includes(status))
    }
  })
})

describe('transition table', () => {
  /** The contract, written out pair by pair — the source of truth for the test. */
  const LEGAL: ReadonlyArray<[RunStatus, RunStatus]> = [
    // queued: starts, turns out to be a duplicate, is superseded by a newer
    // missed occurrence, or is refused/expired/cancelled
    ['queued', 'running'],
    ['queued', 'skipped-duplicate'],
    ['queued', 'skipped-superseded'],
    ['queued', 'failed-and-notified'],
    ['queued', 'expired-missed'],
    ['queued', 'stopped-by-user'],
    // running: step boundaries keep it running; it can end any way or wait
    ['running', 'running'],
    ['running', 'succeeded'],
    ['running', 'failed-and-notified'],
    ['running', 'expired-missed'],
    ['running', 'stopped-by-user'],
    ['running', 'sign-in-requested'],
    ['running', 'ask-human'],
    // waiting: resumes, or ends through deadline/expiry/stop
    ['sign-in-requested', 'running'],
    ['sign-in-requested', 'failed-and-notified'],
    ['sign-in-requested', 'expired-missed'],
    ['sign-in-requested', 'stopped-by-user'],
    ['ask-human', 'running'],
    ['ask-human', 'failed-and-notified'],
    ['ask-human', 'expired-missed'],
    ['ask-human', 'stopped-by-user'],
    ['ask-human', 'skipped-superseded'],
  ]

  test('TRANSITIONS contains exactly the legal pairs', () => {
    const encoded: string[] = []
    for (const [from, targets] of Object.entries(TRANSITIONS)) {
      for (const to of targets) encoded.push(`${from}->${to}`)
    }
    expect([...encoded].sort()).toEqual(LEGAL.map(([from, to]) => `${from}->${to}`).sort())
  })

  test('canTransition accepts every legal pair and rejects every other pair', () => {
    const legal = new Set(LEGAL.map(([from, to]) => `${from}->${to}`))
    for (const from of RUN_STATUSES) {
      for (const to of RUN_STATUSES) {
        expect(canTransition(from, to)).toBe(legal.has(`${from}->${to}`))
      }
    }
  })

  test('illegal transitions are rejected', () => {
    expect(canTransition('succeeded', 'running')).toBe(false)
    expect(canTransition('queued', 'succeeded')).toBe(false)
    expect(canTransition('failed-and-notified', 'failed-and-notified')).toBe(false)
    expect(canTransition('stopped-by-user', 'running')).toBe(false)
    expect(canTransition('skipped-duplicate', 'running')).toBe(false)
    expect(canTransition('running', 'queued')).toBe(false)
    expect(canTransition('sign-in-requested', 'ask-human')).toBe(false)
  })

  test('skipped-superseded is terminal and reachable only from queued, never from running', () => {
    // A missed occurrence is superseded by a newer one BEFORE it runs (policy
    // `latest`, design decision 6 of add-offline-aware-scheduling) — a run
    // that already started is never superseded.
    expect(isTerminal('skipped-superseded')).toBe(true)
    expect(canTransition('queued', 'skipped-superseded')).toBe(true)
    expect(canTransition('running', 'skipped-superseded')).toBe(false)
    expect(canTransition('sign-in-requested', 'skipped-superseded')).toBe(false)
    expect(canTransition('skipped-superseded', 'running')).toBe(false)
  })
})

describe('run state shape', () => {
  test('createRunState produces a fresh queued run', () => {
    const state = createRunState({
      runId: 'run-1',
      workflowId: 'wf-1',
      trigger: 'scheduled',
      startedAtDueRef: '2026-03-01T06:00:00.000Z',
      occurrence: { id: 'wf-1@2026-03-01T06:00:00.000Z', dueTimeIso: '2026-03-01T06:00:00.000Z' },
      resolvedInputs: { month: '2026-02' },
    })
    expect(state.status).toBe('queued')
    expect(state.stepIndex).toBe(0)
    expect(state.restartCount).toBe(0)
    expect(state.log).toEqual([])
    expect(state.occurrence?.id).toBe('wf-1@2026-03-01T06:00:00.000Z')
    expect(state.trigger).toBe('scheduled')
  })

  test('on-demand runs carry no occurrence', () => {
    const state = createRunState({
      runId: 'run-2',
      workflowId: 'wf-1',
      trigger: 'on-demand',
      startedAtDueRef: 'on-demand:2026-03-01T10:00:00.000Z',
    })
    expect(state.occurrence).toBeNull()
    expect(state.trigger).toBe('on-demand')
  })

  test('a fully populated RunState round-trips through JSON', () => {
    const state = createRunState({
      runId: 'run-1',
      workflowId: 'wf-1',
      trigger: 'scheduled',
      startedAtDueRef: '2026-03-01T06:00:00.000Z',
      occurrence: { id: 'wf-1@2026-03-01T06:00:00.000Z', dueTimeIso: '2026-03-01T06:00:00.000Z' },
      resolvedInputs: { month: '2026-02' },
      vars: { label: 'Februar' },
    })
    const busy: typeof state = {
      ...state,
      status: 'ask-human',
      stepIndex: 2,
      restartCount: 1,
      log: [
        {
          stepId: 'go',
          type: 'navigate',
          status: 'warned',
          locatorMatched: 'text=Statements',
          checkResults: [{ check: 'textVisible', passed: true, expected: 'Statements' }],
          warnings: ['fallback locator matched'],
          startedAt: '2026-03-01T06:00:01.000Z',
          endedAt: '2026-03-01T06:00:02.000Z',
        },
      ],
      failure: undefined,
      waiting: { reason: 'captcha', stepId: 'go', sinceIso: '2026-03-01T06:00:03.000Z' },
    }
    const restored = expectJsonRoundTrip(busy)
    expect(restored.waiting?.reason).toBe('captcha')
    expect(restored.log[0]?.type).toBe('navigate')
    expect(restored.log[0]?.checkResults?.[0]?.check).toBe('textVisible')
  })

  test('a skipped-superseded run round-trips through JSON and names its superseder', () => {
    const state = createRunState({
      runId: 'run-3',
      workflowId: 'wf-1',
      trigger: 'scheduled',
      startedAtDueRef: '2026-03-03T06:00:00.000Z',
      occurrence: { id: 'wf-1@2026-03-03T06:00:00.000Z', dueTimeIso: '2026-03-03T06:00:00.000Z' },
    })
    const superseded: typeof state = {
      ...state,
      status: 'skipped-superseded',
      supersededBy: { id: 'wf-1@2026-03-04T06:00:00.000Z', dueTimeIso: '2026-03-04T06:00:00.000Z' },
    }
    const restored = expectJsonRoundTrip(superseded)
    expect(restored.status).toBe('skipped-superseded')
    expect(restored.supersededBy).toEqual({
      id: 'wf-1@2026-03-04T06:00:00.000Z',
      dueTimeIso: '2026-03-04T06:00:00.000Z',
    })
  })
})
