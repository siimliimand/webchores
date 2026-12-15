/**
 * Readiness-view logic tests (add-readiness-check tasks 4.1–4.3): the
 * stored-evidence mapping, the schedule gate by origin (design decision 6),
 * the standing-question choosers and the persistence helpers — pinned in
 * plain Node, no react, no storage, no messaging (the approval-logic.ts
 * pattern).
 */

import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import {
  NOTHING_FOUND_OPTIONS,
  SEVERAL_OPTIONS,
  answersDiffer,
  applyStandingAnswers,
  approvalGateFor,
  firstMismatchText,
  itemChoicesOf,
  nextMonth,
  nextVersionNumber,
  pendingEffectStepIds,
  readinessEvidenceFrom,
  readinessForVersion,
  runUnderWayLine,
  readinessVersionOf,
  scheduleGate,
  standingAnswerNote,
  suggestTrialInputs,
  trialHistoryLine,
} from './readiness-logic'
import type { SelfTestReport, TrialRunRecord, WorkflowRecord } from '../../lib/stores'

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

const NOW = new Date('2026-12-10T08:00:00.000Z')

function step(overrides: Partial<WorkflowStep> & { id: string; type: WorkflowStep['type'] }): WorkflowStep {
  return { expect: {}, effect: 'read', ...overrides } as WorkflowStep
}

function doc(overrides: Partial<WorkflowDocument> = {}): WorkflowDocument {
  return {
    id: 'wf_portal',
    schema: '1.0',
    version: 1,
    name: 'Portal statements',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: { month: { type: 'month', default: '2026-11' } },
    cases: { item: 'get-pdf', nothingFound: 'stop', several: 'ask' },
    steps: [
      step({ id: 'open', type: 'navigate', url: 'https://portal.supplier.example/' }),
      step({ id: 'get-pdf', type: 'download', target: { locators: ['css=#statement'] }, saveAs: 'statement.pdf', expect: { elementPresent: 'css=#statement' } }),
    ],
    ...overrides,
  }
}

function selfTest(overrides: Partial<SelfTestReport> = {}): SelfTestReport {
  return {
    ranAt: '2026-12-09T08:00:00.000Z',
    version: 1,
    passed: true,
    runStatus: 'succeeded',
    steps: [],
    ...overrides,
  }
}

function trial(runId: string, overrides: Partial<TrialRunRecord> = {}): TrialRunRecord {
  return {
    runId,
    ranAt: '2026-12-09T09:00:00.000Z',
    inputs: { month: '2026-10' },
    succeeded: true,
    confirmation: null,
    ...overrides,
  }
}

function record(overrides: Partial<WorkflowRecord> = {}): WorkflowRecord {
  return {
    id: 'wf_portal',
    name: 'Portal statements',
    // The recorder route created this record (decision 6): the gate applies.
    origin: 'recording',
    versions: {
      1: { doc: doc(), importedAt: '2026-12-09T07:00:00.000Z' },
    },
    approvals: {},
    changeLog: [],
    ...overrides,
  }
}

/* ------------------------------------------------------------------ */
/* Stored evidence → readiness evidence                                 */
/* ------------------------------------------------------------------ */

describe('readinessEvidenceFrom', () => {
  test('an absent evidence maps to empty (a new version starts with none)', () => {
    expect(readinessEvidenceFrom(undefined)).toEqual({})
  })

  test('a passing self-test maps to outcome pass without a mismatch', () => {
    const mapped = readinessEvidenceFrom({ selfTest: selfTest() })
    expect(mapped.selfTest).toEqual({ outcome: 'pass' })
  })

  test('a failing self-test names the first mismatching step and check', () => {
    const report = selfTest({
      passed: false,
      firstFailure: { stepId: 'get-pdf', stepLabel: 'download "statement"', check: 'file-type', detail: 'the replay downloaded text/html' },
    })
    const mapped = readinessEvidenceFrom({ selfTest: report })
    expect(mapped.selfTest).toEqual({
      outcome: 'fail',
      firstMismatch: 'step "get-pdf" (download "statement"), check "file-type": the replay downloaded text/html',
    })
  })

  test('firstMismatchText is undefined without a named failure (the run itself failed)', () => {
    expect(firstMismatchText(selfTest({ passed: false, runStatus: 'failed-and-notified' }))).toBeUndefined()
  })

  test('succeeded + confirmed trials count; rejected ones stay (the criterion names them)', () => {
    const mapped = readinessEvidenceFrom({
      trials: [
        trial('run-1', { confirmation: 'confirmed' }),
        trial('run-2', { confirmation: 'rejected', inputs: { month: '2026-07' } }),
      ],
    })
    expect(mapped.trials).toEqual([
      { inputs: { month: '2026-10' }, confirmed: true },
      { inputs: { month: '2026-07' }, confirmed: false },
    ])
  })

  test('a succeeded trial awaiting the answer is NOT evidence (the card still asks)', () => {
    const mapped = readinessEvidenceFrom({ trials: [trial('run-1', { confirmation: null })] })
    expect(mapped.trials).toBeUndefined()
  })

  test('a FAILED trial run is not evidence either (nothing was produced to confirm)', () => {
    const mapped = readinessEvidenceFrom({ trials: [trial('run-1', { succeeded: false })] })
    expect(mapped.trials).toBeUndefined()
  })

  test('the no-other-items answer and the effect confirmations pass through', () => {
    const mapped = readinessEvidenceFrom({ noOtherItems: { at: '2026-12-09T10:00:00.000Z' }, effectConfirmedStepIds: ['hand-step'] })
    expect(mapped.noOtherItems).toBe(true)
    expect(mapped.effectConfirmedStepIds).toEqual(['hand-step'])
  })
})

/* ------------------------------------------------------------------ */
/* The per-version report                                               */
/* ------------------------------------------------------------------ */

describe('readinessForVersion / readinessVersionOf', () => {
  test('the readiness version is the record\u2019s NEWEST version', () => {
    const r = record({ versions: { 1: { doc: doc(), importedAt: 'x' }, 3: { doc: doc({ version: 3 }), importedAt: 'y' }, 2: { doc: doc({ version: 2 }), importedAt: 'z' } } })
    expect(readinessVersionOf(r)).toBe(3)
  })

  test('a ready version: full evidence + answered standing questions → ready', () => {
    const r = record()
    r.versions[1]!.evidence = {
      selfTest: selfTest(),
      trials: [trial('run-1', { confirmation: 'confirmed' }), trial('run-2', { confirmation: 'confirmed', inputs: { month: '2026-09' } })],
    }
    const report = readinessForVersion(r, 1)
    expect(report?.ready).toBe(true)
  })

  test('a new version with no evidence: replay and trials are missing, never failed', () => {
    const report = readinessForVersion(record(), 1)
    expect(report?.ready).toBe(false)
    const replay = report?.items.find((item) => item.id === 'replay-passed')
    const trials = report?.items.find((item) => item.id === 'trials-confirmed')
    expect(replay?.status).toBe('missing')
    expect(trials?.status).toBe('missing')
  })

  test('a rejected trial fails the criterion and names that run', () => {
    const r = record()
    r.versions[1]!.evidence = { trials: [trial('run-1', { confirmation: 'rejected' })] }
    const trials = readinessForVersion(r, 1)?.items.find((item) => item.id === 'trials-confirmed')
    expect(trials?.status).toBe('fail')
    // The reason names the rejected run by its input values (the schema's
    // trial evidence carries no run id).
    expect(trials?.reason).toContain('month "2026-10"')
    expect(trials?.reason).toContain('was not confirmed')
  })

  test('undefined for a version the record does not have', () => {
    expect(readinessForVersion(record(), 9)).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* The schedule gate (design decision 6)                                */
/* ------------------------------------------------------------------ */

describe('runUnderWayLine', () => {
  const trialRun = { workflowId: 'wf_portal', trial: { version: 2 } }
  const none = { activeRun: null, waitingRuns: [], queuedRuns: [] }

  test('says what the started run of THIS version is doing', () => {
    expect(runUnderWayLine({ ...none, activeRun: trialRun }, 'trial', 'wf_portal', 2)).toMatch(/is running/)
    expect(runUnderWayLine({ ...none, queuedRuns: [trialRun] }, 'trial', 'wf_portal', 2)).toMatch(/in the queue/)
    expect(runUnderWayLine({ ...none, waitingRuns: [trialRun] }, 'trial', 'wf_portal', 2)).toMatch(/waiting for you/)
  })

  test('says nothing for another version, another workflow, another kind or no run', () => {
    const runs = { ...none, activeRun: trialRun }
    expect(runUnderWayLine(runs, 'trial', 'wf_portal', 1)).toBeUndefined()
    expect(runUnderWayLine(runs, 'trial', 'wf_other', 2)).toBeUndefined()
    expect(runUnderWayLine(runs, 'selfTest', 'wf_portal', 2)).toBeUndefined()
    expect(runUnderWayLine(none, 'trial', 'wf_portal', 2)).toBeUndefined()
    expect(runUnderWayLine(null, 'trial', 'wf_portal', 2)).toBeUndefined()
  })
})

describe('scheduleGate', () => {
  test('recording origin blocks until ready (spec: Recorded workflow not ready)', () => {
    const gate = scheduleGate('recording', readinessForVersion(record(), 1))
    expect(gate.gated).toBe(true)
    expect(gate.blocked).toBe(true)
  })

  test('recording origin passes once every item passes', () => {
    const r = record()
    r.versions[1]!.evidence = {
      selfTest: selfTest(),
      trials: [trial('run-1', { confirmation: 'confirmed' }), trial('run-2', { confirmation: 'confirmed', inputs: { month: '2026-09' } })],
    }
    expect(scheduleGate('recording', readinessForVersion(r, 1)).blocked).toBe(false)
  })

  test('ai origin is gated exactly like recording', () => {
    expect(scheduleGate('ai', undefined).gated).toBe(true)
    expect(scheduleGate('ai', undefined).blocked).toBe(true)
  })

  test('import and sample origins NEVER block — the report is informational', () => {
    for (const origin of ['import', 'sample'] as const) {
      const gate = scheduleGate(origin, readinessForVersion(record(), 1))
      expect(gate.gated).toBe(false)
      expect(gate.blocked).toBe(false)
    }
  })

  test('a gated origin with NO report blocks too (the safe direction)', () => {
    expect(scheduleGate('recording', undefined).blocked).toBe(true)
  })
})

describe('approvalGateFor', () => {
  test('present only when a gated origin is not ready', () => {
    const gate = approvalGateFor(record(), 1)
    expect(gate).toBeDefined()
    expect(gate?.origin).toBe('recording')
    expect(gate?.report?.items.length).toBe(7)
  })

  test('absent for an import origin even with missing evidence', () => {
    expect(approvalGateFor(record({ origin: 'import' }), 1)).toBeUndefined()
  })

  test('absent for the bundled sample', () => {
    expect(approvalGateFor(record({ id: 'rfc_fetch_sample', origin: undefined }), 1)).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* The standing questions (task 4.3)                                    */
/* ------------------------------------------------------------------ */

describe('the choosers', () => {
  test('the nothing-found options carry the schema\u2019s three answers in order', () => {
    expect(NOTHING_FOUND_OPTIONS.map((option) => option.value)).toEqual(['succeed_empty', 'stop', 'ask'])
    expect(NOTHING_FOUND_OPTIONS.map((option) => option.label)).toEqual(['Finish without a file', 'Stop the run', 'Ask me'])
  })

  test('the several options carry the schema\u2019s two answers in order', () => {
    expect(SEVERAL_OPTIONS.map((option) => option.value)).toEqual(['stop', 'ask'])
    expect(SEVERAL_OPTIONS.map((option) => option.label)).toEqual(['Stop the run', 'Pause and ask me'])
  })

  test('itemChoicesOf offers exactly the download/extract/click steps, in document order', () => {
    const d = doc({
      steps: [
        step({ id: 'open', type: 'navigate', url: 'https://portal.supplier.example/' }),
        step({ id: 'pick-row', type: 'click', target: { locators: ['css=#row'] } }),
        step({ id: 'get-pdf', type: 'download', target: { locators: ['css=#statement'] }, saveAs: 's.pdf' }),
        step({ id: 'read-total', type: 'extract', target: { locators: ['css=#total'] }, set: 'total' }),
        step({ id: 'type-month', type: 'type', target: { locators: ['css=#month'] }, value: '{{month}}' }),
      ],
    })
    expect(itemChoicesOf(d)).toEqual([
      { id: 'pick-row', label: 'pick-row — click' },
      { id: 'get-pdf', label: 'get-pdf — download' },
      { id: 'read-total', label: 'read-total — extract' },
    ])
  })
})

describe('applyStandingAnswers / answersDiffer', () => {
  test('answers are applied and whatever was declared is kept', () => {
    const d = doc({ cases: { item: 'get-pdf' } })
    const next = applyStandingAnswers(d, { item: 'get-pdf', nothingFound: 'succeed_empty', several: 'stop' })
    expect(next.cases).toEqual({ item: 'get-pdf', nothingFound: 'succeed_empty', several: 'stop' })
    // The rest of the document is untouched.
    expect(next.steps).toEqual(d.steps)
    expect(next.inputs).toEqual(d.inputs)
  })

  test('a document without cases gains them; an empty answer set never adds an empty object', () => {
    const without = applyStandingAnswers(doc({ cases: undefined }), {})
    expect(without.cases).toBeUndefined()
    const withItem = applyStandingAnswers(doc({ cases: undefined }), { item: 'get-pdf' })
    expect(withItem.cases).toEqual({ item: 'get-pdf' })
  })

  test('answersDiffer compares against the document, field by field', () => {
    const d = doc() // cases: item get-pdf, nothingFound stop, several ask
    expect(answersDiffer(d, { item: 'get-pdf', nothingFound: 'stop', several: 'ask' })).toBe(false)
    expect(answersDiffer(d, { item: 'get-pdf', nothingFound: 'succeed_empty', several: 'ask' })).toBe(true)
    expect(answersDiffer(doc({ cases: undefined }), { item: 'get-pdf' })).toBe(true)
  })
})

describe('nextVersionNumber / standingAnswerNote', () => {
  test('the next version is highest stored + 1 (1 when the record is empty)', () => {
    expect(nextVersionNumber(record())).toBe(2)
    expect(nextVersionNumber(record({ versions: { 1: { doc: doc(), importedAt: 'x' }, 4: { doc: doc({ version: 4 }), importedAt: 'y' } } }))).toBe(5)
    expect(nextVersionNumber(record({ versions: {} }))).toBe(1)
  })

  test('the change note names what was answered', () => {
    expect(standingAnswerNote({ item: 'get-pdf', nothingFound: 'stop', several: 'ask' })).toBe(
      'Readiness view: named the item step, answered the nothing-found question, answered the several-match question.',
    )
    expect(standingAnswerNote({ nothingFound: 'succeed_empty' })).toBe('Readiness view: answered the nothing-found question.')
  })
})

/* ------------------------------------------------------------------ */
/* Effects settled (design decision 7)                                  */
/* ------------------------------------------------------------------ */

describe('pendingEffectStepIds', () => {
  test('with a recording, the recorder\u2019s answers settle the recorded steps', () => {
    const d = doc({
      steps: [
        step({ id: 'search', type: 'click', target: { locators: ['css=#s'] } }),
        step({ id: 'added-later', type: 'click', target: { locators: ['css=#x'] } }),
      ],
    })
    // `search` was answered on the review screen; `added-later` is not part
    // of the recording → needs the one-tap confirmation.
    const pending = pendingEffectStepIds(d, { search: { answer: 'show-only', dataSent: true } }, [])
    expect(pending).toEqual(['added-later'])
  })

  test('a recorded data-sent step with an UNANSWERED question needs the tap too', () => {
    const d = doc({ steps: [step({ id: 'search', type: 'click', target: { locators: ['css=#s'] } })] })
    expect(pendingEffectStepIds(d, { search: { dataSent: true } }, [])).toEqual(['search'])
  })

  test('without a recording, the document\u2019s declared effects settle it', () => {
    const d = doc({
      steps: [
        step({ id: 'declared-read', type: 'click', target: { locators: ['css=#a'] } }),
        step({ id: 'no-answer', type: 'click', effect: undefined, target: { locators: ['css=#b'] } } as WorkflowStep),
        step({ id: 'already-confirmed', type: 'click', effect: undefined, target: { locators: ['css=#c'] } } as WorkflowStep),
        step({ id: 'writes', type: 'click', effect: 'write', target: { locators: ['css=#d'] } } as WorkflowStep),
      ],
    })
    // `writes` is the readiness report's FAILURE — never offered a
    // read-only confirmation here; `already-confirmed` has its stored tap.
    expect(pendingEffectStepIds(d, undefined, ['already-confirmed'])).toEqual(['no-answer'])
  })
})

/* ------------------------------------------------------------------ */
/* Trials (task 4.1)                                                    */
/* ------------------------------------------------------------------ */

describe('suggestTrialInputs', () => {
  test('month inputs are bumped one month forward (the trial must differ from the recording)', () => {
    const values = suggestTrialInputs(doc({ inputs: { month: { type: 'month', default: '2026-11' } } }), NOW)
    expect(values.month).toBe('2026-12')
  })

  test('december wraps to january of the next year', () => {
    expect(nextMonth('2026-12')).toBe('2027-01')
    expect(nextMonth('2026-08')).toBe('2026-09')
    expect(nextMonth('2026-1')).toBeUndefined()
    expect(nextMonth('november')).toBeUndefined()
  })

  test('non-month inputs keep their resolved value as the starting point', () => {
    const values = suggestTrialInputs(
      doc({ inputs: { month: { type: 'month', default: '2026-11' }, label: { type: 'text', default: 'Q3' } } }),
      NOW,
    )
    expect(values.label).toBe('Q3')
    expect(values.month).toBe('2026-12')
  })
})

describe('trialHistoryLine', () => {
  const relative = (iso: string): string => (iso === '2026-12-09T09:00:00.000Z' ? '1 d ago' : 'unknown time')

  test('a confirmed trial says so', () => {
    expect(trialHistoryLine(trial('run-1', { confirmation: 'confirmed' }), NOW, relative)).toBe(
      'Ran with month = 2026-10 · you confirmed the result · 1 d ago',
    )
  })

  test('a rejected trial says so; a pending one says it awaits the answer; a failed run failed', () => {
    expect(trialHistoryLine(trial('run-2', { confirmation: 'rejected' }), NOW, relative)).toContain('you said: wrong result')
    expect(trialHistoryLine(trial('run-3', { confirmation: null }), NOW, relative)).toContain('awaiting your answer')
    expect(trialHistoryLine(trial('run-4', { succeeded: false }), NOW, relative)).toContain('the run failed')
  })

  test('no input values reads honestly', () => {
    expect(trialHistoryLine(trial('run-5', { inputs: {} }), NOW, relative)).toContain('Ran with no input values')
  })
})
