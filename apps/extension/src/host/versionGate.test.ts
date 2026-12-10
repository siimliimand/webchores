/**
 * Version-gate tests (add-ratings-and-autonomy tasks 3.3 + 4.1/4.2, design
 * decisions 5 and 6).
 *
 * - The pure verdict (`evaluateCaseResult`) is tested directly over every
 *   expect shape (design decision 5: mustSucceed / mustNotSucceed /
 *   mustNotReproduce by SHA-256, by filename+size fingerprint, by extracted
 *   value).
 * - The gate functions run against the REAL stores over MemoryDriver; the
 *   starter's entries are recorded by a spy enqueue (unit), and integration
 *   tests drive startVersionGate through a REAL host so the replay actually
 *   runs, the verdict is cached and the gate reads back `canApprove` — the
 *   same harness shape as runner.test.ts.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState, type RunState } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { StoreError } from '../lib/errors'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  enqueueRun,
  importWorkflow,
  isRunResultOutboxEntry,
  loadAutonomyEvents,
  loadAutonomyStates,
  loadCaseReplayResult,
  loadCaseReplayResults,
  loadResultOutbox,
  loadRunQueue,
  loadSucceededKeys,
  loadTestCasesFor,
  retireTestCase,
  saveCaseReplayResult,
  saveTestCase,
  setActiveRun,
  setActiveVersion,
  type QueueEntry,
  type TestCaseRecord,
} from '../lib/stores'
import { makeDoc, makeFetchDoc, makeHarness, portalDomain, type HostHarness } from './fakes'
import {
  assertVersionGatePassed,
  evaluateCaseResult,
  readVersionGate,
  recordCaseReplayOutcome,
  startVersionGate,
  type VersionGateDeps,
} from './versionGate'

const WF = 'wf_gate'

let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** A failed-run test case (the common shape), overridable per test. */
function makeCase(overrides: Partial<TestCaseRecord> = {}): TestCaseRecord {
  return {
    id: 'run-old:failed-run',
    workflowId: WF,
    runId: 'run-old',
    version: 1,
    createdAt: '2026-12-01T00:00:00.000Z',
    dueTimeIso: null,
    origin: 'failed-run',
    problem: 'Run run-old failed: the page changed',
    // Already-RESOLVED values (task 3.2): the gate feeds these verbatim.
    inputs: { month: '2024-01' },
    outcome: { status: 'failed-and-notified' },
    expect: { mustSucceed: true },
    active: true,
    ...overrides,
  }
}

/** A spy deps: records entries, never starts them. */
function spyDeps(enqueued: QueueEntry[]): VersionGateDeps {
  return {
    now: () => new Date('2026-12-10T08:00:00.000Z'),
    enqueue: async (entry) => {
      enqueued.push(entry)
    },
  }
}

/** An active-run RunState carrying the case-replay markers. */
function caseReplayRun(runId: string, caseId: string, version: number): RunState {
  return {
    ...createRunState({
      runId,
      workflowId: WF,
      trigger: 'on-demand',
      startedAtDueRef: `${WF}@on-demand:2026-12-10T08:00:00.000Z`,
    }),
    replay: true as const,
    caseReplay: { caseId, version },
  }
}

/** Capture the thrown error instead of a rejected-expectation dance. */
async function thrown(promise: Promise<void>): Promise<StoreError> {
  try {
    await promise
  } catch (error) {
    return error as StoreError
  }
  throw new Error('expected the gate to refuse')
}

/* ------------------------------------------------------------------ */
/* startVersionGate                                                    */
/* ------------------------------------------------------------------ */

describe('startVersionGate', () => {
  test('enqueues one replay per ACTIVE case, with the case inputs verbatim and both markers', async () => {
    await saveTestCase(makeCase({ id: 'c1', runId: 'r1', inputs: { month: '2024-01' } }))
    await saveTestCase(makeCase({ id: 'c2', runId: 'r2', inputs: {}, origin: 'wrong' }))
    const enqueued: QueueEntry[] = []

    const counts = await startVersionGate(WF, 3, spyDeps(enqueued))

    expect(counts).toEqual({ started: 2, skipped: 0 })
    expect(enqueued).toHaveLength(2)
    expect(enqueued.map((entry) => entry.caseReplay)).toEqual([
      { caseId: 'c1', version: 3 },
      { caseId: 'c2', version: 3 },
    ])
    for (const entry of enqueued) {
      expect(entry.replay).toBe(true) // the diagnostic flag: no notices, no counts, no idempotency writes
      expect(entry.trigger).toBe('on-demand')
      expect(entry.occurrence).toBeNull()
      expect(entry.version).toBe(3) // the CANDIDATE version, not the case's recorded one
      expect(entry.workflowId).toBe(WF)
    }
    // The case's stored (already-resolved) inputs ride verbatim — never
    // re-resolved against today's clock.
    expect(enqueued[0]?.resolvedInputs).toEqual({ month: '2024-01' })
  })

  test('a cached verdict (pass OR fail) skips the replay — an answer is an answer', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(makeCase({ id: 'c2' }))
    await saveCaseReplayResult({ caseId: 'c1', version: 2, status: 'pass', at: '2026-12-02T00:00:00.000Z' })
    await saveCaseReplayResult({ caseId: 'c2', version: 2, status: 'fail', detail: 'nope', at: '2026-12-02T00:00:00.000Z' })
    const enqueued: QueueEntry[] = []

    const counts = await startVersionGate(WF, 2, spyDeps(enqueued))

    expect(counts).toEqual({ started: 0, skipped: 2 })
    expect(enqueued).toHaveLength(0)
  })

  test('the cache is per version: a verdict for another version does not skip', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveCaseReplayResult({ caseId: 'c1', version: 1, status: 'pass', at: '2026-12-02T00:00:00.000Z' })

    const counts = await startVersionGate(WF, 2, spyDeps([]))

    expect(counts).toEqual({ started: 1, skipped: 0 })
  })

  test('retired cases are never replayed (design decision 5: replays stay bounded + on purpose)', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(
      makeCase({
        id: 'c2',
        active: false,
        retiredAt: '2026-12-03T00:00:00.000Z',
        retiredReason: 'site no longer lists 2024',
      }),
    )
    const enqueued: QueueEntry[] = []

    const counts = await startVersionGate(WF, 2, spyDeps(enqueued))

    expect(counts).toEqual({ started: 1, skipped: 0 })
    expect(enqueued[0]?.caseReplay?.caseId).toBe('c1')
  })
})

/* ------------------------------------------------------------------ */
/* readVersionGate: the canApprove truth table                         */
/* ------------------------------------------------------------------ */

describe('readVersionGate', () => {
  test('zero active cases: the gate passes vacuously', async () => {
    const gate = await readVersionGate(WF, 3)
    expect(gate).toEqual({ workflowId: WF, version: 3, cases: [], canApprove: true })
  })

  test('all cases cached pass → canApprove true', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(makeCase({ id: 'c2' }))
    await saveCaseReplayResult({ caseId: 'c1', version: 2, status: 'pass', at: '2026-12-02T00:00:00.000Z' })
    await saveCaseReplayResult({ caseId: 'c2', version: 2, status: 'pass', at: '2026-12-02T00:00:00.000Z' })

    const gate = await readVersionGate(WF, 2)

    expect(gate.canApprove).toBe(true)
    expect(gate.cases).toEqual([
      { caseId: 'c1', status: 'pass' },
      { caseId: 'c2', status: 'pass' },
    ])
  })

  test('one cached fail blocks (detail rides along), one pass does not', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(makeCase({ id: 'c2' }))
    await saveCaseReplayResult({ caseId: 'c1', version: 2, status: 'pass', at: '2026-12-02T00:00:00.000Z' })
    await saveCaseReplayResult({
      caseId: 'c2',
      version: 2,
      status: 'fail',
      detail: 'the replay did not succeed: step "s1" failed',
      at: '2026-12-02T00:00:00.000Z',
    })

    const gate = await readVersionGate(WF, 2)

    expect(gate.canApprove).toBe(false)
    expect(gate.cases).toEqual([
      { caseId: 'c1', status: 'pass' },
      { caseId: 'c2', status: 'fail', detail: 'the replay did not succeed: step "s1" failed' },
    ])
  })

  test('a queued entry carrying the marker for this version+case reads as running', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    const enqueued: QueueEntry[] = []
    await startVersionGate(WF, 2, spyDeps(enqueued))
    await enqueueRun(enqueued[0] as QueueEntry) // the replay is queued but not started yet
    expect(await loadRunQueue()).toHaveLength(1)

    const gate = await readVersionGate(WF, 2)

    expect(gate.cases).toEqual([{ caseId: 'c1', status: 'running' }])
    expect(gate.canApprove).toBe(false)
  })

  test('the ACTIVE run carrying the marker reads as running; another version reads pending', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(makeCase({ id: 'c2' }))
    await setActiveRun(caseReplayRun('run-gate', 'c1', 2))

    const gate = await readVersionGate(WF, 2)

    expect(gate.cases).toEqual([
      { caseId: 'c1', status: 'running' },
      { caseId: 'c2', status: 'pending' },
    ])
    expect(gate.canApprove).toBe(false)

    // The same run gates a DIFFERENT version: nothing is running for v3.
    const other = await readVersionGate(WF, 3)
    expect(other.cases).toEqual([
      { caseId: 'c1', status: 'pending' },
      { caseId: 'c2', status: 'pending' },
    ])
  })

  test('a case with no cache and nothing in flight is pending — pending blocks approval', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))

    const gate = await readVersionGate(WF, 2)

    expect(gate.cases).toEqual([{ caseId: 'c1', status: 'pending' }])
    expect(gate.canApprove).toBe(false)
  })

  test('retired cases never appear, even with a cached fail on record', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(
      makeCase({ id: 'c2', active: false, retiredAt: '2026-12-03T00:00:00.000Z', retiredReason: 'site no longer lists 2024' }),
    )
    await saveCaseReplayResult({ caseId: 'c1', version: 2, status: 'pass', at: '2026-12-02T00:00:00.000Z' })
    // c2 even has a cached FAIL — retired, so it must not block (the spec's retire scenario).
    await saveCaseReplayResult({ caseId: 'c2', version: 2, status: 'fail', detail: 'old blocker', at: '2026-12-02T00:00:00.000Z' })

    const gate = await readVersionGate(WF, 2)

    expect(gate.cases).toEqual([{ caseId: 'c1', status: 'pass' }])
    expect(gate.canApprove).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* assertVersionGatePassed                                             */
/* ------------------------------------------------------------------ */

describe('assertVersionGatePassed', () => {
  test('silent when every active case is cached pass', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveCaseReplayResult({ caseId: 'c1', version: 2, status: 'pass', at: '2026-12-02T00:00:00.000Z' })
    await expect(assertVersionGatePassed(WF, 2)).resolves.toBeUndefined()
  })

  test('silent (vacuous) with zero active cases', async () => {
    await expect(assertVersionGatePassed(WF, 2)).resolves.toBeUndefined()
  })

  test('throws the contractual StoreError naming the count, the first blocker and its detail', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    await saveTestCase(makeCase({ id: 'c2' }))
    await saveCaseReplayResult({ caseId: 'c1', version: 4, status: 'pass', at: '2026-12-02T00:00:00.000Z' })
    await saveCaseReplayResult({
      caseId: 'c2',
      version: 4,
      status: 'fail',
      detail: 'the replay did not succeed: step "s1" failed (STEP_FAILED): the page changed',
      at: '2026-12-02T00:00:00.000Z',
    })

    const error = await thrown(assertVersionGatePassed(WF, 4))
    expect(error).toBeInstanceOf(StoreError)
    expect(error.code).toBe('version-gate-blocking')
    expect(error.message).toBe(
      '1 of 2 saved test cases still block version 4: c2 — the replay did not succeed: step "s1" failed (STEP_FAILED): the page changed; retire a case only on purpose.',
    )
  })

  test('a running or pending blocker names its status in place of a detail', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    const enqueued: QueueEntry[] = []
    await startVersionGate(WF, 2, spyDeps(enqueued))
    await enqueueRun(enqueued[0] as QueueEntry)

    const error = await thrown(assertVersionGatePassed(WF, 2))
    expect(error).toBeInstanceOf(StoreError)
    expect(error.message).toBe('1 of 1 saved test cases still block version 2: c1 — running; retire a case only on purpose.')
  })
})

/* ------------------------------------------------------------------ */
/* evaluateCaseResult: every expect shape (design decision 5)          */
/* ------------------------------------------------------------------ */

describe('evaluateCaseResult', () => {
  const baseCase = makeCase()

  test('mustSucceed + replay succeeded → pass', () => {
    expect(evaluateCaseResult(baseCase, { status: 'succeeded' })).toEqual({ status: 'pass' })
  })

  test('mustSucceed + replay failed: the detail names the failing step', () => {
    const verdict = evaluateCaseResult(baseCase, {
      status: 'failed-and-notified',
      failure: { code: 'STEP_FAILED', stepId: 's1', message: 'the October row is gone' },
    })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('step "s1"')
    expect(verdict.detail).toContain('STEP_FAILED')
    expect(verdict.detail).toContain('the October row is gone')
  })

  test('mustSucceed + a non-succeeded ending without a failure names the ending honestly', () => {
    const verdict = evaluateCaseResult(baseCase, { status: 'stopped-by-user' })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('stopped-by-user')
  })

  test('a flagged file reproduced by SHA-256 fails, naming the saving step and the flagged step', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'file-sha256', stepId: 'dl', sha256: 'abc123' }] },
    })
    const verdict = evaluateCaseResult(testCase, {
      status: 'succeeded',
      files: [{ stepId: 'dl2', filename: 'whatever.pdf', mime: 'application/pdf', sizeBytes: 99, sha256: 'abc123' }],
    })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('step "dl2"')
    expect(verdict.detail).toContain('flagged at step "dl"')
    expect(verdict.detail).toContain('SHA-256')
  })

  test('a hashless fact does NOT satisfy a sha ban — the fingerprint never stands in for bytes', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'file-sha256', stepId: 'dl', sha256: 'abc123' }] },
    })
    // Same filename+size the flagged run had, but NO hash on the fact: the
    // device cannot compare bytes, so it does not claim a match.
    const verdict = evaluateCaseResult(testCase, {
      status: 'succeeded',
      files: [{ stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234 }],
    })
    expect(verdict).toEqual({ status: 'pass' })
  })

  test('sha available takes precedence: same filename+size but a DIFFERENT hash is not a reproduction', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'file-sha256', stepId: 'dl', sha256: 'abc123' }] },
    })
    const verdict = evaluateCaseResult(testCase, {
      status: 'succeeded',
      files: [{ stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234, sha256: 'different' }],
    })
    expect(verdict).toEqual({ status: 'pass' })
  })

  test('a flagged file reproduced by filename+size fingerprint fails', () => {
    const testCase = makeCase({
      origin: 'needs-fix',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'file-fingerprint', stepId: 'dl', filename: 'statement.pdf', sizeBytes: 1234 }] },
    })
    const verdict = evaluateCaseResult(testCase, {
      status: 'succeeded',
      files: [{ stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234 }],
    })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('statement.pdf')
    expect(verdict.detail).toContain('1234')
    expect(verdict.detail).toContain('step "dl"')
  })

  test('a fingerprint ban with the same name but a different size does not match', () => {
    const testCase = makeCase({
      origin: 'needs-fix',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'file-fingerprint', stepId: 'dl', filename: 'statement.pdf', sizeBytes: 1234 }] },
    })
    const verdict = evaluateCaseResult(testCase, {
      status: 'succeeded',
      files: [{ stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 999 }],
    })
    expect(verdict).toEqual({ status: 'pass' })
  })

  test('a flagged file with NO replay file fact at all counts as not-reproduced (the flow did not save it)', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: {
        mustSucceed: true,
        mustNotReproduce: [
          { kind: 'file-fingerprint', stepId: 'dl', filename: 'statement.pdf', sizeBytes: 1234 },
          { kind: 'file-sha256', stepId: 'dl', sha256: 'abc123' },
        ],
      },
    })
    expect(evaluateCaseResult(testCase, { status: 'succeeded' })).toEqual({ status: 'pass' })
    expect(evaluateCaseResult(testCase, { status: 'succeeded', files: [] })).toEqual({ status: 'pass' })
  })

  test('a flagged extracted value reproduced verbatim fails, naming the key', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'extracted-value', key: 'row_total', value: '$0.00' }] },
    })
    const verdict = evaluateCaseResult(testCase, { status: 'succeeded', extractedValues: { row_total: '$0.00', other: 'x' } })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('"row_total"')
    expect(verdict.detail).toContain('$0.00')
  })

  test('a different extracted value for the same key passes', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: true, mustNotReproduce: [{ kind: 'extracted-value', key: 'row_total', value: '$0.00' }] },
    })
    expect(evaluateCaseResult(testCase, { status: 'succeeded', extractedValues: { row_total: '$42.00' } })).toEqual({ status: 'pass' })
    expect(evaluateCaseResult(testCase, { status: 'succeeded', extractedValues: {} })).toEqual({ status: 'pass' })
  })

  test('mustNotSucceed: a replay that SUCCEEDED fails ("it should have stopped")', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: false, mustNotSucceed: true },
    })
    const verdict = evaluateCaseResult(testCase, { status: 'succeeded' })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('should have stopped')
  })

  test('mustNotSucceed: a replay that did not succeed passes the success clause', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: false, mustNotSucceed: true },
    })
    expect(evaluateCaseResult(testCase, { status: 'failed-and-notified', failure: { code: 'STEP_FAILED', message: 'x' } })).toEqual({
      status: 'pass',
    })
  })

  test('mustNotSucceed still checks reproductions: a failed replay that reproduced the flagged value fails', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: { mustSucceed: false, mustNotSucceed: true, mustNotReproduce: [{ kind: 'extracted-value', key: 'row', value: 'wrong-row' }] },
    })
    const verdict = evaluateCaseResult(testCase, {
      status: 'failed-and-notified',
      failure: { code: 'STEP_FAILED', message: 'x' },
      extractedValues: { row: 'wrong-row' },
    })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('"row"')
  })

  test('the first reproduced ban wins when several match', () => {
    const testCase = makeCase({
      origin: 'wrong',
      expect: {
        mustSucceed: true,
        mustNotReproduce: [
          { kind: 'extracted-value', key: 'row', value: 'bad' },
          { kind: 'file-fingerprint', stepId: 'dl', filename: 'statement.pdf', sizeBytes: 1 },
        ],
      },
    })
    const verdict = evaluateCaseResult(testCase, {
      status: 'succeeded',
      files: [{ stepId: 'dl', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1 }],
      extractedValues: { row: 'bad' },
    })
    expect(verdict.status).toBe('fail')
    expect(verdict.detail).toContain('"row"')
  })
})

/* ------------------------------------------------------------------ */
/* Integration: gate → real queue → real run → cached verdict          */
/* ------------------------------------------------------------------ */

describe('the gate through a real host', () => {
  let h: HostHarness

  /** A one-step gate doc (per-version step ids, so the log proves which doc ran). */
  function makeGateDoc(version: number, expectText: string): WorkflowDocument {
    return makeDoc({
      id: WF,
      schema: '1.0',
      version,
      name: `Gate v${version}`,
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: {},
      steps: [
        {
          id: `v${version}-nav`,
          type: 'navigate',
          url: `https://${portalDomain()}/statements`,
          expect: { textVisible: expectText },
          onFail: 'stop',
        },
      ],
    })
  }

  beforeEach(async () => {
    h = await makeHarness()
    await importWorkflow(makeFetchDoc(WF)) // v1 (the version the case was captured from)
    await importWorkflow(makeGateDoc(2, 'Statements')) // the candidate
    await setActiveVersion(WF, 1) // the ACTIVE version stays v1: the gate replays the pinned v2
  })

  test('startVersionGate replays through the real queue, the verdict is cached, the gate opens', async () => {
    const testCase = await saveTestCase(makeCase())
    const enqueued: QueueEntry[] = []

    const counts = await startVersionGate(WF, 2, {
      now: () => h.clock.now(),
      enqueue: async (entry) => {
        enqueued.push(entry)
        await h.host.enqueue(entry)
      },
    })

    expect(counts).toEqual({ started: 1, skipped: 0 })
    // The one-step doc finished inside startRun: the verdict is cached.
    const cached = await loadCaseReplayResult(2, testCase.id)
    expect(cached?.status).toBe('pass')

    const gate = await readVersionGate(WF, 2)
    expect(gate.cases).toEqual([{ caseId: testCase.id, status: 'pass' }])
    expect(gate.canApprove).toBe(true)
    await expect(assertVersionGatePassed(WF, 2)).resolves.toBeUndefined()

    // The three "nevers" for the diagnostic run (design decision 6):
    // - no notice through the outbox;
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.noticeWanted).toBe(false)
    // - no autonomy-level write (the engine saw nothing);
    expect(await loadAutonomyStates()).toEqual({})
    expect(await loadAutonomyEvents()).toEqual({})
    // - no idempotency write (this doc declares no key; the keyed-doc case is pinned in runner.test.ts).
    expect(await loadSucceededKeys()).toEqual([])
  })

  test('a broken version fails the case and keeps approval blocked (the gate does its job)', async () => {
    await importWorkflow(makeGateDoc(3, 'This text is not on the page')) // a version that breaks
    const testCase = await saveTestCase(makeCase())

    const counts = await startVersionGate(WF, 3, {
      now: () => h.clock.now(),
      enqueue: async (entry) => {
        await h.host.enqueue(entry)
      },
    })
    expect(counts).toEqual({ started: 1, skipped: 0 })

    const cached = await loadCaseReplayResult(3, testCase.id)
    expect(cached?.status).toBe('fail')
    expect(cached?.detail).toContain('v3-nav') // the failing step is named

    const gate = await readVersionGate(WF, 3)
    expect(gate.canApprove).toBe(false)
    const error = await thrown(assertVersionGatePassed(WF, 3))
    expect(error.code).toBe('version-gate-blocking')

    // The failed diagnostic replay did not become a new test case, and the
    // recorded case list is unchanged (replays never capture, decision 6).
    expect(await loadTestCasesFor(WF)).toHaveLength(1)
  })
})

/* ------------------------------------------------------------------ */
/* recordCaseReplayOutcome: the hook's own edges                       */
/* ------------------------------------------------------------------ */

describe('recordCaseReplayOutcome', () => {
  test('no-op without the marker (an ordinary run never touches the cache)', async () => {
    const state: RunState = {
      ...createRunState({
        runId: 'run-plain',
        workflowId: WF,
        trigger: 'on-demand',
        startedAtDueRef: `${WF}@on-demand:2026-12-10T08:00:00.000Z`,
      }),
      status: 'succeeded',
    }
    await recordCaseReplayOutcome(state)
    expect(Object.keys(await loadCaseReplayResults())).toEqual([])
  })

  test('a case that vanished mid-replay caches an honest fail, not a pass', async () => {
    const state = caseReplayRun('run-gone', 'never-existed', 2)
    state.status = 'succeeded'
    await recordCaseReplayOutcome(state)

    const cached = await loadCaseReplayResult(2, 'never-existed')
    expect(cached?.status).toBe('fail')
    expect(cached?.detail).toContain('no longer on this device')
  })

  test('a case retired mid-replay caches an honest fail naming the retirement', async () => {
    await saveTestCase(makeCase({ id: 'c1' }))
    const state = caseReplayRun('run-retired', 'c1', 2)
    state.status = 'succeeded'
    // The case retires AFTER the replay started (the marker is already riding).
    await retireTestCase(WF, 'c1', 'site no longer lists 2024')
    await recordCaseReplayOutcome(state)

    const cached = await loadCaseReplayResult(2, 'c1')
    expect(cached?.status).toBe('fail')
    expect(cached?.detail).toContain('retired')
  })
})
