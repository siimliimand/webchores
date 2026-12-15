/**
 * The on-demand form's pure logic (task 3.4, design decision 5 of
 * harden-run-correctness): the prefill is the NEXT occurrence's resolved
 * inputs (time-relative defaults against the due time), and the re-run
 * prompt fires exactly when the resolved key already succeeded — with the
 * recorded moment from run history when history can name it.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState, FakeClock } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../../lib/storage'
import { appendRunRecord, addSucceededKey, importWorkflow, loadRunHistory, type RunRecord } from '../../lib/stores'
import { makeDoc } from '../../host/fakes'
import { prefillValues, previousSuccessAt, rerunPromptFor } from './onDemand'

/** A monthly fetch doc: time-relative input + a key resolved from it. */
function monthlyDoc(id: string) {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Monthly ${id}`,
    kind: 'fetch',
    trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', lateRunDays: 2, catchUp: 'each' },
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: { month: { type: 'month', default: 'previous_month' } },
    idempotencyKey: 'fetch-{{month}}',
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/statements', expect: { textVisible: 'Statements' }, onFail: 'stop' },
    ],
  })
}



let clock: FakeClock

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  clock = new FakeClock('2026-11-25T08:00:00.000Z')
})

describe('prefillValues with remembered inputs (add-workflow-memory task 5.4)', () => {
  const rememberedDoc = makeDoc({
    id: 'wf_pages',
    schema: '1.0',
    version: 1,
    name: 'Pages',
    kind: 'fetch',
    permissions: { domains: ['shop.example'], writes: false },
    inputs: { page: { type: 'number', default: 1, remember: { add: 1 } } },
    steps: [{ id: 's1', type: 'navigate', url: 'https://shop.example/products?page={{page}}', expect: { textVisible: 'Products' }, onFail: 'stop' }],
  })

  test('starts from the stored value, so the form shows what the next scheduled run would read', () => {
    expect(prefillValues(rememberedDoc, clock.now(), { page: '8' })).toEqual({ page: '8' })
  })

  test('without a stored value it starts from the default', () => {
    expect(prefillValues(rememberedDoc, clock.now())).toEqual({ page: '1' })
  })
})

describe('prefillValues', () => {
  test('a scheduled workflow prefills with the NEXT occurrence\u2019s resolved inputs (due time as the reference)', () => {
    const doc = monthlyDoc('wf_prefill')
    // Now is 25 Nov; the next occurrence is 1 Dec — `previous_month`
    // resolves against THAT due time, so November (not October).
    expect(prefillValues(doc, clock.now())).toEqual({ month: '2026-11' })
  })

  test('a workflow without a trigger resolves against NOW', () => {
    const doc = monthlyDoc('wf_notrig')
    const plain = { ...doc, trigger: undefined, idempotencyKey: undefined }
    expect(prefillValues(plain, clock.now())).toEqual({ month: '2026-10' })
  })

  test('an unresolvable set (a required input without a default) prefills nothing', () => {
    const doc = makeDoc({
      id: 'wf_required',
      schema: '1.0',
      version: 1,
      name: 'Required',
      kind: 'fetch',
      permissions: { domains: ['portal.supplier.example'], writes: false },
      inputs: { account: { type: 'text', required: true } },
      steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/{{account}}', expect: { textVisible: 'X' }, onFail: 'stop' }],
    })
    expect(prefillValues(doc, clock.now())).toEqual({})
  })
})

describe('rerunPromptFor + previousSuccessAt', () => {
  test('asks with the recorded moment when the resolved key already succeeded', async () => {
    const doc = monthlyDoc('wf_prompt')
    await importWorkflow(doc)
    // A succeeded run of the November occurrence.
    const state = createRunState({
      runId: 'run-nov',
      workflowId: doc.id,
      trigger: 'scheduled',
      startedAtDueRef: `${doc.id}@2026-11-01T08:00:00.000Z`,
      occurrence: { id: `${doc.id}@2026-11-01T08:00:00.000Z`, dueTimeIso: '2026-11-01T08:00:00.000Z' },
      resolvedInputs: { month: '2026-11' },
    })
    const record: RunRecord = { runId: 'run-nov', workflowId: doc.id, occurrenceId: `${doc.id}@2026-11-01T08:00:00.000Z`, state: { ...state, status: 'succeeded' }, recordedAt: '2026-11-01T08:04:00.000Z' }
    await appendRunRecord(record)
    await addSucceededKey('fetch-2026-11')

    const prompt = rerunPromptFor(doc, { month: '2026-11' }, new Set(['fetch-2026-11']), await loadRunHistory())
    expect(prompt).toBe('Already fetched on 2026-11-01 08:04 UTC. Fetch again?')
  })

  test('no prompt when the key has not succeeded (or the workflow declares no key)', () => {
    const doc = monthlyDoc('wf_clean')
    expect(rerunPromptFor(doc, { month: '2026-11' }, new Set(['fetch-2026-10']), [])).toBeNull()
    const noKey = { ...monthlyDoc('wf_nokey'), idempotencyKey: undefined }
    expect(rerunPromptFor(noKey, { month: '2026-11' }, new Set(['fetch-2026-11']), [])).toBeNull()
  })

  test('history without a matching success still asks (honestly, without a date)', async () => {
    const doc = monthlyDoc('wf_uncapped')
    await addSucceededKey('fetch-2026-11')
    const prompt = rerunPromptFor(doc, { month: '2026-11' }, new Set(['fetch-2026-11']), [])
    expect(prompt).toBe('Already fetched on this device. Fetch again?')
  })

  test('previousSuccessAt scans backwards and only matches succeeded records of this workflow', async () => {
    const doc = monthlyDoc('wf_scan')
    const base = createRunState({
      runId: 'run-x',
      workflowId: doc.id,
      trigger: 'scheduled',
      startedAtDueRef: `${doc.id}@2026-11-01T08:00:00.000Z`,
      resolvedInputs: { month: '2026-11' },
    })
    await appendRunRecord({ runId: 'run-fail', workflowId: doc.id, state: { ...base, status: 'failed-and-notified', runId: 'run-fail' }, recordedAt: '2026-11-01T08:04:00.000Z' })
    await appendRunRecord({ runId: 'run-ok-1', workflowId: doc.id, state: { ...base, status: 'succeeded', runId: 'run-ok-1' }, recordedAt: '2026-11-02T08:00:00.000Z' })
    await appendRunRecord({ runId: 'run-ok-2', workflowId: doc.id, state: { ...base, status: 'succeeded', runId: 'run-ok-2' }, recordedAt: '2026-11-03T08:00:00.000Z' })
    await appendRunRecord({ runId: 'run-other', workflowId: 'wf_other', state: { ...base, status: 'succeeded', runId: 'run-other' }, recordedAt: '2026-11-04T08:00:00.000Z' })
    expect(previousSuccessAt(await loadRunHistory(), doc.id, doc, 'fetch-2026-11')).toBe('2026-11-03 08:00 UTC')
    expect(previousSuccessAt(await loadRunHistory(), doc.id, doc, 'fetch-2025-01')).toBeNull()
  })
})
