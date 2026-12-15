/**
 * Trial-run tests (add-readiness-check task 3.3): the prompt evidence
 * (first extracted values), the terminal hook's stored record over the
 * REAL stores (MemoryDriver), and the confirmation answers.
 */

import { describe, expect, test } from 'vitest'
import { FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { importWorkflow, loadTrialRuns, type StoredAttachmentRef, type TrialRunRecord } from '../lib/stores'
import { makeDoc, portalDomain } from './fakes'
import { firstExtractedValues, recordTrialOutcome, setTrialConfirmation, TRIAL_EXTRACTED_LIMIT } from './trialRuns'

const clock = new FakeClock('2026-12-10T08:00:00.000Z')

function trialDoc() {
  return makeDoc({
    id: 'wf_trial',
    schema: '1.0',
    version: 1,
    name: 'Fetch statements',
    kind: 'fetch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: { month: { type: 'month', default: '2026-10' } },
    steps: [
      { id: 'nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      { id: 'grab', type: 'extract', set: 'balance', target: { locators: ['css=#balance'] }, expect: {}, onFail: 'stop' },
      { id: 'grab2', type: 'extract', set: 'period', target: { locators: ['css=#period'] }, expect: {}, onFail: 'stop' },
    ],
  })
}

/** A finished trial run state (succeeded unless told otherwise). */
function trialState(overrides: Partial<Parameters<typeof recordTrialOutcome>[0]> = {}): Parameters<typeof recordTrialOutcome>[0] {
  return {
    runId: 'run-trial-1',
    workflowId: 'wf_trial',
    occurrence: null,
    trigger: 'on-demand',
    status: 'succeeded',
    stepIndex: 3,
    vars: { balance: '€1,234.50', period: 'October 2026' },
    resolvedInputs: { month: '2026-10' },
    restartCount: 0,
    startedAtDueRef: 'ref',
    log: [],
    trial: { version: 1 },
    ...overrides,
  }
}

describe('firstExtractedValues', () => {
  test('collects the extract steps\u2019 set variables in document order', () => {
    expect(firstExtractedValues(trialDoc(), { balance: '€1,234.50', period: 'October 2026', noise: 'x' })).toEqual({
      balance: '€1,234.50',
      period: 'October 2026',
    })
  })

  test('caps at the limit (the prompt shows the FIRST values)', () => {
    const doc = makeDoc({
      ...trialDoc(),
      steps: [
        { id: 'a', type: 'extract', set: 'a', target: { locators: ['css=#a'] }, expect: {}, onFail: 'stop' },
        { id: 'b', type: 'extract', set: 'b', target: { locators: ['css=#b'] }, expect: {}, onFail: 'stop' },
        { id: 'c', type: 'extract', set: 'c', target: { locators: ['css=#c'] }, expect: {}, onFail: 'stop' },
        { id: 'd', type: 'extract', set: 'd', target: { locators: ['css=#d'] }, expect: {}, onFail: 'stop' },
      ],
    })
    const values = firstExtractedValues(doc, { a: '1', b: '2', c: '3', d: '4' })
    expect(Object.keys(values)).toEqual(['a', 'b', 'c'])
    expect(TRIAL_EXTRACTED_LIMIT).toBe(3)
  })

  test('falls back to the step id when no name is set, skipping unextracted names', () => {
    const doc = makeDoc({
      ...trialDoc(),
      steps: [{ id: 'grab', type: 'extract', target: { locators: ['css=#balance'] }, expect: {}, onFail: 'stop' }],
    })
    expect(firstExtractedValues(doc, { grab: '€5' })).toEqual({ grab: '€5' })
    expect(firstExtractedValues(doc, {})).toEqual({})
  })
})

describe('recordTrialOutcome', () => {
  test('stores the succeeded trial per version, unanswered, with prompt evidence', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    const files: StoredAttachmentRef[] = [
      { runId: 'run-trial-1', stepId: 'grab', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 48_213 },
    ]
    await recordTrialOutcome(trialState(), trialDoc(), clock.now(), files)
    const trials = await loadTrialRuns('wf_trial', 1)
    expect(trials).toHaveLength(1)
    const record = trials[0] as TrialRunRecord
    expect(record.runId).toBe('run-trial-1')
    expect(record.succeeded).toBe(true)
    expect(record.confirmation).toBeNull()
    expect(record.inputs).toEqual({ month: '2026-10' })
    expect(record.file).toEqual({ filename: 'statement.pdf', sizeBytes: 48_213 })
    expect(record.extractedFirst).toEqual({ balance: '€1,234.50', period: 'October 2026' })
    expect(record.ranAt).toBe('2026-12-10T08:00:00.000Z')
  })

  test('keeps the rows a collect step would have added, capped, and nothing else about them', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    const rows = Array.from({ length: 60 }, (_, index) => ({ Name: `item ${index}`, Link: `https://shop.example/${index}` }))
    await recordTrialOutcome(
      trialState({ collectPending: [{ stepId: 'save', file: 'WebChores/products.csv', mode: 'append', separator: 'comma', columns: ['Name', 'Link'], rows }] }),
      trialDoc(),
      clock.now(),
    )
    const record = (await loadTrialRuns('wf_trial', 1))[0]
    expect(record?.collected).toHaveLength(1)
    expect(record?.collected?.[0]?.total).toBe(60)
    expect(record?.collected?.[0]?.rows).toHaveLength(50)
    expect(record?.collected?.[0]?.file).toBe('WebChores/products.csv')
  })

  test('a failed trial is recorded as evidence too (never a prompt)', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    await recordTrialOutcome(trialState({ status: 'failed-and-notified', failure: { code: 'EXPECT_MISMATCH', message: 'not met' } }), trialDoc(), clock.now())
    const record = (await loadTrialRuns('wf_trial', 1))[0]
    expect(record?.succeeded).toBe(false)
    expect(record?.confirmation).toBeNull()
    expect(record?.file).toBeUndefined()
    expect(record?.extractedFirst).toBeUndefined()
  })

  test('runs without the trial marker store nothing', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    const { trial: _trial, ...plain } = trialState()
    void _trial
    await recordTrialOutcome(plain, trialDoc(), clock.now())
    expect(await loadTrialRuns('wf_trial', 1)).toEqual([])
  })
})

describe('setTrialConfirmation', () => {
  test('the confirm answer lands on the stored record', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    await recordTrialOutcome(trialState(), trialDoc(), clock.now())
    const result = await setTrialConfirmation('wf_trial', 1, 'run-trial-1', true)
    expect(result).toEqual({ ok: true })
    const record = (await loadTrialRuns('wf_trial', 1))[0]
    expect(record?.confirmation).toBe('confirmed')
    expect(record?.answeredAt).toBeTypeOf('string')
  })

  test('a reject answer is stored too (the report names the run)', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    await recordTrialOutcome(trialState(), trialDoc(), clock.now())
    const result = await setTrialConfirmation('wf_trial', 1, 'run-trial-1', false)
    expect(result).toEqual({ ok: true })
    expect((await loadTrialRuns('wf_trial', 1))[0]?.confirmation).toBe('rejected')
  })

  test('an unknown run id is refused (a stale prompt creates no orphan record)', async () => {
    setStorageDriver(new MemoryDriver())
    await importWorkflow(trialDoc(), { source: 'recording' })
    const result = await setTrialConfirmation('wf_trial', 1, 'run-gone', true)
    expect(result).toEqual({ ok: false, error: expect.stringContaining('not a stored trial') })
    expect(await loadTrialRuns('wf_trial', 1)).toEqual([])
  })
})
