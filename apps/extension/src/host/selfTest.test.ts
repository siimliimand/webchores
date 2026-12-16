/**
 * Self-test tests (add-readiness-check task 3.2, design decision 4). The
 * pure pieces — the recorded baseline, the replay-side observations, the
 * per-step comparison — are pinned directly; the starter and the terminal
 * hook run against the REAL stores over MemoryDriver with a recording
 * reader fake (the replay tests' harness shape).
 */

import { describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import type { RecordingDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { getSelfTestResult, importWorkflow, loadVersionEvidence, type StoredAttachmentRef } from '../lib/stores'
import { portalDomain } from './fakes'
import { makeQueueEntry } from './queue'
import {
  collectSelfTestObservations,
  evaluateSelfTest,
  recordedBaselineFrom,
  recordedInputValues,
  recordedStepLabel,
  recordSelfTestOutcome,
  startSelfTestRun,
  type SelfTestObservations,
} from './selfTest'
import { makeDoc } from './fakes'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const HOST = portalDomain()

/** A recording of: navigate to the statements page, then click the link. */
function makeRecording(overrides: Partial<RecordingDocument> = {}): RecordingDocument {
  return {
    kind: 'recording',
    schema: '1.0',
    id: 'wf_selftest',
    workflowId: 'wf_selftest',
    name: 'Fetch statements',
    capturedAt: '2026-12-01T10:00:00.000Z',
    domains: [HOST],
    inputs: {},
    steps: [
      {
        id: 'nav',
        type: 'navigate',
        url: `https://${HOST}/statements`,
        capture: {
          url: `https://${HOST}/statements`,
          locators: [{ locator: 'css=body', matches: 1 }],
          dataSent: false,
        },
      },
      {
        id: 'click-statement',
        type: 'click',
        target: { locators: ['role=link[name="December statement"]'] },
        capture: {
          url: `https://${HOST}/statements`,
          locators: [{ locator: 'role=link[name="December statement"]', matches: 1 }],
          a11y: { role: 'link', name: 'December statement' },
          dataSent: false,
        },
      },
    ],
    ...overrides,
  }
}

/** The matching draft: the same ids, the recorded page as a navigate + a click. */
function makeDraft() {
  return makeDoc({
    id: 'wf_selftest',
    schema: '1.0',
    version: 1,
    name: 'Fetch statements',
    kind: 'fetch',
    permissions: { domains: [HOST], writes: false },
    inputs: {},
    steps: [
      { id: 'nav', type: 'navigate', url: `https://${HOST}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      {
        id: 'click-statement',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=link[name="December statement"]'] },
        expect: { textVisible: 'Downloaded' },
        onFail: 'stop',
      },
    ],
  })
}

/** A passed log entry for a step (no declared checks unless given). */
function logEntry(stepId: string, checks?: Array<{ check: string; passed: boolean; expected?: string }>, status: 'passed' | 'failed' = 'passed') {
  return {
    stepId,
    type: 'navigate',
    status,
    startedAt: '2026-12-01T10:00:01.000Z',
    endedAt: '2026-12-01T10:00:02.000Z',
    ...(checks !== undefined ? { checkResults: checks } : {}),
  }
}

/* ------------------------------------------------------------------ */
/* recordedBaselineFrom / labels / recorded values                     */
/* ------------------------------------------------------------------ */

describe('recordedBaselineFrom', () => {
  test('one baseline per recorded step, with the recorded page URL', () => {
    const baseline = recordedBaselineFrom(makeRecording(), {})
    expect(baseline.map((step) => step.stepId)).toEqual(['nav', 'click-statement'])
    expect(baseline[0]?.expectedUrl).toBe(`https://${HOST}/statements`)
    expect(baseline[1]?.expectedUrl).toBe(`https://${HOST}/statements`)
  })

  test('placeholders in a captured URL substitute the recorded values', () => {
    const recording = makeRecording({
      steps: [
        {
          id: 'nav',
          type: 'navigate',
          url: `https://${HOST}/statements?month={{month}}`,
          capture: {
            url: `https://${HOST}/statements?month={{month}}`,
            locators: [{ locator: 'css=body', matches: 1 }],
            dataSent: false,
          },
        },
      ],
    })
    const baseline = recordedBaselineFrom(recording, { month: '2026-12' })
    expect(baseline[0]?.expectedUrl).toBe(`https://${HOST}/statements?month=2026-12`)
  })

  test('recordedStepLabel names the action and the accessible name', () => {
    const recording = makeRecording()
    expect(recordedStepLabel(recording.steps[0] as never)).toBe('open the page')
    expect(recordedStepLabel(recording.steps[1] as never)).toBe('click "December statement"')
  })

  test('recordedInputValues prefers the captured mapping value over the stored default', () => {
    const doc = makeDraft()
    doc.inputs.month = { type: 'month', default: '2026-01' }
    expect(recordedInputValues(doc, { month: { value: '2026-12', type: 'month' } })).toEqual({ month: '2026-12' })
    expect(recordedInputValues(doc, {})).toEqual({ month: '2026-01' })
  })
})

/* ------------------------------------------------------------------ */
/* collectSelfTestObservations                                         */
/* ------------------------------------------------------------------ */

describe('collectSelfTestObservations', () => {
  const draft = makeDraft()

  test('navigate URLs resolve with the run values and carry to the steps on that page', () => {
    const doc = makeDoc({ ...draft, inputs: { month: { type: 'month', default: '2026-12' } }, steps: [
      { id: 'nav', type: 'navigate', url: `https://${HOST}/statements?month={{month}}`, expect: {}, onFail: 'stop' },
      { id: 'click-statement', type: 'click', effect: 'read', target: { locators: ['css=a'] }, expect: {}, onFail: 'stop' },
    ] })
    const observations = collectSelfTestObservations(
      doc,
      { resolvedInputs: { month: '2026-12' }, vars: {}, log: [logEntry('nav'), logEntry('click-statement')] },
    )
    expect(observations.nav?.url).toBe(`https://${HOST}/statements?month=2026-12`)
    // The click ran on the page the navigate opened (recordings are linear).
    expect(observations['click-statement']?.url).toBe(`https://${HOST}/statements?month=2026-12`)
    expect(observations.nav?.log?.stepId).toBe('nav')
  })

  test('kept download refs land on the step that downloaded', () => {
    const files: StoredAttachmentRef[] = [
      { runId: 'run-1', stepId: 'click-statement', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1200 },
    ]
    const observations = collectSelfTestObservations(draft, { resolvedInputs: {}, vars: {}, log: [] }, files)
    expect(observations['click-statement']?.file).toEqual({ filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1200 })
  })

  test('extract steps report their set variable from the run vars', () => {
    const doc = makeDoc({ ...draft, steps: [
      { id: 'grab', type: 'extract', set: 'balance', target: { locators: ['css=#balance'] }, expect: {}, onFail: 'stop' },
    ] })
    const observations = collectSelfTestObservations(doc, { resolvedInputs: {}, vars: { balance: '€1,234.50' }, log: [] })
    expect(observations.grab?.extracted).toEqual({ balance: '€1,234.50' })
  })
})

/* ------------------------------------------------------------------ */
/* evaluateSelfTest (design decision 4, check by check)                */
/* ------------------------------------------------------------------ */

interface EvalParams {
  baseline?: ReturnType<typeof recordedBaselineFrom>
  observations?: SelfTestObservations
  runStatus?: 'succeeded' | 'failed-and-notified'
  runFailure?: string
}

function evaluate({ baseline, observations, runStatus = 'succeeded', runFailure }: EvalParams = {}) {
  const recording = makeRecording()
  return evaluateSelfTest({
    baseline: baseline ?? recordedBaselineFrom(recording, {}),
    observations:
      observations ??
      ({
        nav: { url: `https://${HOST}/statements`, log: logEntry('nav') },
        'click-statement': { url: `https://${HOST}/statements`, log: logEntry('click-statement') },
      } satisfies SelfTestObservations),
    runStatus,
    ...(runFailure !== undefined ? { runFailure } : {}),
    ranAt: '2026-12-10T08:00:00.000Z',
    version: 1,
  })
}

describe('repeats with conditions and result pages', () => {
  const steps = (ran: string[]) => {
    const doc = makeDraft()
    doc.steps = [
      { id: 'read', type: 'extract', target: { locators: ['css=dd'] }, set: 'kind' },
      { id: 'check_read', type: 'branch', left: '{{kind}}', op: 'contains', right: 'part', thenStep: 'row', elseStep: 'back' },
      { id: 'row', type: 'extract', target: { locators: ['css=h1'] }, set: 'title' },
      { id: 'back', type: 'navigate', url: `https://${HOST}/list` },
    ] as never
    const observations = collectSelfTestObservations(doc, { resolvedInputs: {}, vars: {}, log: ran.map((id) => logEntry(id)) } as never)
    const baseline = ['read', 'row', 'back'].map((stepId) => ({ stepId, stepLabel: stepId }))
    return evaluate({ baseline, observations })
  }

  test('steps after a condition no tested item matched are said to be skipped, not failed', () => {
    const report = steps(['read', 'check_read', 'back'])
    expect(report.passed).toBe(true)
    expect(report.steps[1]?.checks).toEqual([{ check: 'expects', status: 'skipped', detail: expect.stringContaining('none of the items') }])
  })

  test('a step outside the condition, or with a condition that never ran, still fails', () => {
    expect(steps(['read', 'check_read']).firstFailure?.stepId).toBe('back')
    expect(steps(['read', 'back']).firstFailure?.stepId).toBe('row')
  })

  test('the click on the next result page is part of the repeat, not a step to look for', () => {
    const recording = makeRecording()
    const last = recording.steps[1] as RecordingDocument['steps'][number]
    last.capture.pages = { by: 'link', count: 5 }
    expect(recordedBaselineFrom(recording, {}).map((step) => step.stepId)).toEqual(['nav'])
  })
})

describe('tabs (add-condition-paths-tabs-and-google-files 5.4)', () => {
  test('a click in main leads to a page that is unknown also after a visit to another tab', () => {
    const doc = makeDraft()
    doc.steps = [
      { id: 'go', type: 'navigate', url: `https://${HOST}/list` },
      { id: 'open', type: 'click', target: { locators: ['css=a'] } },
      { id: 'prices', type: 'tab', name: 'Prices', url: `https://${HOST}/prices`, expect: {} },
      { id: 'read', type: 'extract', target: { locators: ['css=p'] }, set: 'p' },
      { id: 'back', type: 'tab', name: 'main', expect: {} },
    ] as never
    const observations = collectSelfTestObservations(doc, { resolvedInputs: {}, vars: {}, log: [] } as never)
    expect(observations.prices?.clickedSince).toBeUndefined()
    expect(observations.read?.url).toBe(`https://${HOST}/prices`)
    expect(observations.back?.clickedSince).toBe(true)
    expect(observations.back?.url).toBe(`https://${HOST}/list`)
  })
})

describe('conditions with two paths (add-condition-paths-tabs-and-google-files 3.8)', () => {
  const run = (ran: string[]) => {
    const doc = makeDraft()
    doc.steps = [
      { id: 'read', type: 'extract', target: { locators: ['css=dd'] }, set: 'price' },
      { id: 'check_read', type: 'branch', left: '{{price}}', op: '<', right: '1500', as: 'number', thenStep: 'cheap', elseStep: 'dear', paths: { then: ['cheap'], else: ['dear'] } },
      { id: 'cheap', type: 'extract', target: { locators: ['css=h1'] }, set: 'a' },
      { id: 'dear', type: 'extract', target: { locators: ['css=h2'] }, set: 'b' },
      { id: 'common', type: 'navigate', url: `https://${HOST}/list` },
    ] as never
    const observations = collectSelfTestObservations(doc, { resolvedInputs: {}, vars: {}, log: ran.map((id) => logEntry(id)) } as never)
    const baseline = ['read', 'cheap', 'dear', 'common'].map((stepId) => ({ stepId, stepLabel: stepId }))
    return evaluate({ baseline, observations })
  }

  test('the path that was taken is checked, the other one is skipped, and the result names it as not tested', () => {
    const report = run(['read', 'check_read', 'cheap', 'common'])
    expect(report.passed).toBe(true)
    expect(report.steps.find((step) => step.stepId === 'dear')?.checks).toEqual([{ check: 'expects', status: 'skipped', detail: expect.stringContaining('“Otherwise”') }])
    expect(report.untestedPaths).toEqual(['Otherwise'])
  })

  test('the other way round names "If yes"; when both were taken nothing is untested', () => {
    expect(run(['read', 'check_read', 'dear', 'common']).untestedPaths).toEqual(['If yes'])
    expect(run(['read', 'check_read', 'cheap', 'dear', 'common']).untestedPaths).toBeUndefined()
  })

  test('a step of the common part that did not run still fails', () => {
    expect(run(['read', 'check_read', 'cheap']).firstFailure?.stepId).toBe('common')
  })
})

describe('evaluateSelfTest', () => {
  test('a faithful replay passes, with one report per recorded step', () => {
    const report = evaluate()
    expect(report.passed).toBe(true)
    expect(report.firstFailure).toBeUndefined()
    expect(report.steps.map((step) => step.stepId)).toEqual(['nav', 'click-statement'])
    expect(report.steps[0]?.checks.map((check) => check.status)).toEqual(['pass', 'pass'])
  })

  test('a different host fails the page check and names the first mismatching step', () => {
    const report = evaluate({
      observations: {
        nav: { url: 'https://evil.example/statements', log: logEntry('nav') },
        'click-statement': { url: 'https://evil.example/statements', log: logEntry('click-statement') },
      },
    })
    expect(report.passed).toBe(false)
    expect(report.firstFailure?.stepId).toBe('nav')
    expect(report.firstFailure?.check).toBe('page')
    expect(report.steps[0]?.checks[0]?.detail).toContain('evil.example')
  })

  test('a different path fails the page check (the spec\u2019s first-mismatch rule)', () => {
    const report = evaluate({
      observations: {
        nav: { url: `https://${HOST}/other`, log: logEntry('nav') },
        'click-statement': { url: `https://${HOST}/other`, log: logEntry('click-statement') },
      },
    })
    expect(report.passed).toBe(false)
    expect(report.firstFailure?.check).toBe('page')
    expect(report.steps[0]?.checks[0]?.status).toBe('fail')
  })

  test('a page URL this build cannot observe is skipped, not passed silently', () => {
    const report = evaluate({
      observations: {
        nav: { log: logEntry('nav') }, // executed, but no URL was resolved
        'click-statement': { log: logEntry('click-statement') }, // executed, also without a URL
      },
    })
    // The page comparison is honestly "not observed", never a fake pass.
    expect(report.steps[0]?.checks.find((check) => check.check === 'page')?.status).toBe('skipped')
    expect(report.steps[0]?.checks.find((check) => check.check === 'expects')?.status).toBe('pass')
    expect(report.steps[1]?.checks.find((check) => check.check === 'page')?.status).toBe('skipped')
    expect(report.passed).toBe(true)
  })

  test('a failed declared expect fails the expects check naming the check', () => {
    const report = evaluate({
      observations: {
        nav: { url: `https://${HOST}/statements`, log: logEntry('nav') },
        'click-statement': {
          url: `https://${HOST}/statements`,
          log: logEntry('click-statement', [{ check: 'textVisible', passed: false, expected: 'Downloaded' }], 'failed'),
        },
      },
    })
    expect(report.passed).toBe(false)
    expect(report.firstFailure?.stepId).toBe('click-statement')
    expect(report.firstFailure?.check).toBe('expects')
    expect(report.firstFailure?.detail).toContain('textVisible')
  })

  test('a step the replay never executed fails its expects check', () => {
    const report = evaluate({
      observations: { nav: { url: `https://${HOST}/statements`, log: logEntry('nav') } },
    })
    expect(report.passed).toBe(false)
    expect(report.firstFailure?.stepId).toBe('click-statement')
    expect(report.firstFailure?.check).toBe('expects')
    expect(report.firstFailure?.detail).toContain('did not execute')
  })

  test('an HTML error page where a PDF was recorded fails the download step\u2019s file-type check (the spec scenario)', () => {
    const recording = makeRecording({
      steps: [
        {
          id: 'download-pdf',
          type: 'download' as never,
          target: { locators: ['role=link[name="statement"]'] },
          saveAs: 'statement.pdf',
          capture: {
            url: `https://${HOST}/statements`,
            locators: [{ locator: 'role=link[name="statement"]', matches: 1 }],
            dataSent: false,
          },
        } as never,
      ],
    })
    const baseline = recordedBaselineFrom(recording, {})
    baseline[0]!.file = { mime: 'application/pdf', sizeBytes: 500_000 } // the recorded PDF
    const report = evaluate({
      baseline,
      observations: {
        'download-pdf': {
          url: `https://${HOST}/statements`,
          log: logEntry('download-pdf'),
          file: { filename: 'error.html', mime: 'text/html', sizeBytes: 900 },
        },
      },
    })
    expect(report.passed).toBe(false)
    expect(report.firstFailure?.stepId).toBe('download-pdf')
    expect(report.firstFailure?.check).toBe('file-type')
    expect(report.firstFailure?.detail).toContain('text/html')
    expect(report.firstFailure?.detail).toContain('application/pdf')
  })

  test('a missing download where one was recorded fails the file-type check', () => {
    const recording = makeRecording()
    const baseline = recordedBaselineFrom(recording, {})
    baseline[1]!.file = { mime: 'application/pdf', sizeBytes: 500_000 }
    const report = evaluate({ baseline, observations: {
      nav: { url: `https://${HOST}/statements`, log: logEntry('nav') },
      'click-statement': { url: `https://${HOST}/statements`, log: logEntry('click-statement') },
    } })
    expect(report.firstFailure?.stepId).toBe('click-statement')
    expect(report.firstFailure?.check).toBe('file-type')
  })

  test('the size band is 0.5–2× of the recorded size, edges inclusive', () => {
    const withFile = (sizeBytes: number) => {
      const baseline = recordedBaselineFrom(makeRecording(), {})
      baseline[1]!.file = { mime: 'application/pdf', sizeBytes: 1000 }
      const report = evaluate({ baseline, observations: {
        nav: { url: `https://${HOST}/statements`, log: logEntry('nav') },
        'click-statement': { url: `https://${HOST}/statements`, log: logEntry('click-statement'), file: { mime: 'application/pdf', sizeBytes } },
      } })
      return report.steps[1]?.checks.find((check) => check.check === 'file-size')?.status
    }
    expect(withFile(500)).toBe('pass') // exactly 0.5×
    expect(withFile(2000)).toBe('pass') // exactly 2×
    expect(withFile(499)).toBe('fail')
    expect(withFile(2001)).toBe('fail')
    expect(withFile(1500)).toBe('pass') // regenerated files need no byte equality
  })

  test('extracted values must equal the recorded ones', () => {
    const baseline = recordedBaselineFrom(makeRecording(), {})
    baseline[1]!.extracted = { balance: '€1,234.50' }
    const ok = evaluate({ baseline, observations: {
      nav: { url: `https://${HOST}/statements`, log: logEntry('nav') },
      'click-statement': { url: `https://${HOST}/statements`, log: logEntry('click-statement'), extracted: { balance: '€1,234.50' } },
    } })
    expect(ok.passed).toBe(true)
    const drifted = evaluate({ baseline, observations: {
      nav: { url: `https://${HOST}/statements`, log: logEntry('nav') },
      'click-statement': { url: `https://${HOST}/statements`, log: logEntry('click-statement'), extracted: { balance: '€2,000.00' } },
    } })
    expect(drifted.passed).toBe(false)
    expect(drifted.firstFailure?.check).toBe('extracted')
    expect(drifted.firstFailure?.detail).toContain('balance')
  })

  test('a replay that did not succeed fails even when no step check did', () => {
    const report = evaluate({ runStatus: 'failed-and-notified', runFailure: 'the watchdog ended the run' })
    expect(report.passed).toBe(false)
    expect(report.runFailure).toBe('the watchdog ended the run')
  })
})

/* ------------------------------------------------------------------ */
/* startSelfTestRun + recordSelfTestOutcome (over the real stores)     */
/* ------------------------------------------------------------------ */

const clock = new FakeClock('2026-12-10T08:00:00.000Z')

describe('startSelfTestRun', () => {
  test('enqueues an on-demand entry of the pinned version, marked selfTest, with the recorded values', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(makeDraft(), { source: 'recording' })
    const doc = makeDraft()
    doc.version = 1
    await importWorkflow({ ...doc, version: 1 }, { source: 'recording' })
    const enqueued: Array<Record<string, unknown>> = []
    const result = await startSelfTestRun('wf_selftest', 1, {
      recordings: { load: async (workflowId) => (workflowId === 'wf_selftest' ? makeRecording() : undefined) },
      mappingEntries: async () => ({}),
      enqueue: async (entry) => {
        enqueued.push(entry as unknown as Record<string, unknown>)
      },
      now: () => clock.now(),
    })
    expect(result.ok).toBe(true)
    expect(enqueued).toHaveLength(1)
    const entry = enqueued[0] ?? {}
    expect(entry.trigger).toBe('on-demand')
    expect(entry.version).toBe(1)
    expect(entry.selfTest).toEqual({ version: 1 })
    expect(entry.occurrence).toBeNull()
  })

  test('refuses honestly when no recording exists (nothing to compare against)', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(makeDraft(), { source: 'recording' })
    const result = await startSelfTestRun('wf_selftest', 1, {
      recordings: { load: async () => undefined },
      mappingEntries: async () => ({}),
      enqueue: async () => {},
      now: () => clock.now(),
    })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('No recording exists') })
  })

  test('refuses when the version is missing', async () => {
    setStorageDriver(new MemoryDriver())
    const result = await startSelfTestRun('wf_missing', 3, {
      recordings: { load: async () => makeRecording() },
      mappingEntries: async () => ({}),
      enqueue: async () => {},
      now: () => clock.now(),
    })
    expect(result).toEqual({ ok: false, error: expect.stringContaining('no version 3') })
  })
})

describe('recordSelfTestOutcome', () => {
  test('stores the evaluated report under (workflow, version)', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(makeDraft(), { source: 'recording' })
    const doc = makeDraft()
    const state = {
      runId: 'run-st-1',
      workflowId: 'wf_selftest',
      occurrence: null,
      trigger: 'on-demand' as const,
      status: 'succeeded' as const,
      stepIndex: 2,
      vars: {},
      resolvedInputs: {},
      restartCount: 0,
      startedAtDueRef: 'ref',
      log: [logEntry('nav'), logEntry('click-statement')],
      selfTest: { version: 1 },
    }
    await recordSelfTestOutcome(state, doc, {
      recordings: { load: async () => makeRecording() },
      mappingEntries: async () => ({}),
      now: clock.now(),
    })
    const report = await getSelfTestResult('wf_selftest', 1)
    expect(report?.passed).toBe(true)
    expect(report?.version).toBe(1)
    expect(report?.runStatus).toBe('succeeded')
    expect(report?.steps).toHaveLength(2)
  })

  test('a failed replay stores a failing report naming the run failure', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow({ ...makeDraft(), version: 2, changeNote: 'a reworded locator' }, { source: 'recording' })
    const state = {
      runId: 'run-st-2',
      workflowId: 'wf_selftest',
      occurrence: null,
      trigger: 'on-demand' as const,
      status: 'failed-and-notified' as const,
      stepIndex: 1,
      vars: {},
      resolvedInputs: {},
      restartCount: 0,
      startedAtDueRef: 'ref',
      log: [logEntry('nav')],
      failure: { code: 'EXPECT_MISMATCH', stepId: 'click-statement', message: 'expected result not met' },
      selfTest: { version: 2 },
    }
    await recordSelfTestOutcome(state, makeDraft(), {
      recordings: { load: async () => makeRecording() },
      mappingEntries: async () => ({}),
      now: clock.now(),
    })
    const report = await getSelfTestResult('wf_selftest', 2)
    expect(report?.passed).toBe(false)
    // The never-executed click fails its expects check; the run failure rides too.
    expect(report?.firstFailure?.stepId).toBe('click-statement')
    expect(report?.runFailure).toBe('expected result not met')
  })

  test('runs without the marker store nothing', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(makeDraft(), { source: 'recording' })
    const state = {
      runId: 'run-plain',
      workflowId: 'wf_selftest',
      occurrence: null,
      trigger: 'on-demand' as const,
      status: 'succeeded' as const,
      stepIndex: 2,
      vars: {},
      resolvedInputs: {},
      restartCount: 0,
      startedAtDueRef: 'ref',
      log: [],
    }
    await recordSelfTestOutcome(state, makeDraft(), { recordings: undefined, mappingEntries: undefined, now: clock.now() })
    expect(await loadVersionEvidence('wf_selftest', 1)).toBeUndefined()
  })
})

describe('the evidence a new version starts with', () => {
  test('a new version entry has no evidence (design decision 5)', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(makeDraft(), { source: 'recording' })
    const doc = { ...makeDraft(), version: 2, changeNote: 'one locator reworded' }
    await importWorkflow(doc, { source: 'recording' })
    expect(await getSelfTestResult('wf_selftest', 2)).toBeUndefined()
    // ...while version 1 keeps its own.
    const state = {
      runId: 'run-st-3',
      workflowId: 'wf_selftest',
      occurrence: null,
      trigger: 'on-demand' as const,
      status: 'succeeded' as const,
      stepIndex: 2,
      vars: {},
      resolvedInputs: {},
      restartCount: 0,
      startedAtDueRef: 'ref',
      log: [logEntry('nav'), logEntry('click-statement')],
      selfTest: { version: 1 },
    }
    await recordSelfTestOutcome(state, makeDraft(), {
      recordings: { load: async () => makeRecording() },
      mappingEntries: async () => ({}),
      now: clock.now(),
    })
    expect((await getSelfTestResult('wf_selftest', 1))?.passed).toBe(true)
    expect(await getSelfTestResult('wf_selftest', 2)).toBeUndefined()
  })
})

describe('queue entry shape', () => {
  test('makeQueueEntry stays marker-free; the starter spreads selfTest on', () => {
    const entry = makeQueueEntry({
      runId: 'run-x',
      workflowId: 'wf_selftest',
      version: 1,
      occurrence: null,
      trigger: 'on-demand',
      resolvedInputs: {},
      now: clock.now(),
    })
    expect('selfTest' in entry).toBe(false)
    expect({ ...entry, selfTest: { version: 1 } }.selfTest).toEqual({ version: 1 })
  })
})

describe('collectSelfTestObservations with tabs (task 4.6)', () => {
  test('a step in the second tab sees that tab\'s page, and main keeps its own', () => {
    const doc = {
      id: 'w', schema: '1.0', version: 1, name: 'n', kind: 'fetch', permissions: { domains: ['x.example'], writes: false }, inputs: {},
      steps: [
        { id: 'a', type: 'navigate', url: 'https://x.example/list', expect: {} },
        { id: 'b', type: 'tab', name: 'Prices', url: 'https://x.example/prices', expect: {} },
        { id: 'c', type: 'extract', set: 'p', target: { locators: ['css=.p'] }, expect: {} },
        { id: 'd', type: 'tab', name: 'main', expect: {} },
        { id: 'e', type: 'extract', set: 'q', target: { locators: ['css=.q'] }, expect: {} },
      ],
    } as never
    const seen = collectSelfTestObservations(doc, { resolvedInputs: {}, vars: {}, log: [] })
    expect(seen['c']?.url).toBe('https://x.example/prices')
    expect(seen['e']?.url).toBe('https://x.example/list')
  })
})
