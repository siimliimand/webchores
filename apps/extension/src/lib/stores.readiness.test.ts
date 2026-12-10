/**
 * The readiness-evidence store APIs (add-readiness-check tasks 3.2–3.4,
 * design decision 5): every piece is stored PER (workflow, version), a new
 * version starts with none, and the JSON round-trip through MemoryDriver
 * pins the serialisable shapes.
 */

import { describe, expect, test } from 'vitest'
import { beforeEach } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from './storage'
import {
  getSelfTestResult,
  importWorkflow,
  loadEffectConfirmations,
  loadTrialRuns,
  loadVersionEvidence,
  recordTrialRun,
  setEffectConfirmations,
  setNoOtherItems,
  setSelfTestResult,
  type SelfTestReport,
  type TrialRunRecord,
} from './stores'

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
})

function doc(id: string, version: number): WorkflowDocument {
  return {
    id,
    schema: '1.0',
    version,
    name: `WF ${id}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: { textVisible: 'Portal' }, onFail: 'stop' }],
  }
}

function report(version: number, passed = true): SelfTestReport {
  return {
    ranAt: '2026-12-10T08:00:00.000Z',
    version,
    passed,
    runStatus: 'succeeded',
    steps: [{ stepId: 's1', stepLabel: 'open the page', checks: [{ check: 'page', status: 'pass', detail: 'same host and path' }] }],
  }
}

function trial(runId: string, overrides: Partial<TrialRunRecord> = {}): TrialRunRecord {
  return {
    runId,
    ranAt: '2026-12-10T08:00:00.000Z',
    inputs: { month: '2026-10' },
    succeeded: true,
    confirmation: null,
    ...overrides,
  }
}

describe('self-test results per version', () => {
  test('stored and read back per (workflow, version)', async () => {
    await importWorkflow(doc('wf_ev', 1), { source: 'recording' })
    await importWorkflow(doc('wf_ev', 2), { source: 'recording' })
    await setSelfTestResult('wf_ev', 1, report(1))
    await setSelfTestResult('wf_ev', 2, report(2, false))
    expect((await getSelfTestResult('wf_ev', 1))?.passed).toBe(true)
    expect((await getSelfTestResult('wf_ev', 2))?.passed).toBe(false)
    expect(await getSelfTestResult('wf_ev', 3)).toBeUndefined()
    expect(await getSelfTestResult('wf_other', 1)).toBeUndefined()
  })

  test('re-setting replaces the earlier result (the newest self-test is the evidence)', async () => {
    await importWorkflow(doc('wf_ev2', 1), { source: 'recording' })
    await setSelfTestResult('wf_ev2', 1, report(1, false))
    await setSelfTestResult('wf_ev2', 1, report(1, true))
    expect((await getSelfTestResult('wf_ev2', 1))?.passed).toBe(true)
    expect((await getSelfTestResult('wf_ev2', 1))?.steps).toHaveLength(1)
  })

  test('a missing workflow or version throws the usual store errors', async () => {
    await importWorkflow(doc('wf_ev3', 1), { source: 'recording' })
    await expect(setSelfTestResult('wf_gone', 1, report(1))).rejects.toMatchObject({ code: 'workflow-not-found' })
    await expect(setSelfTestResult('wf_ev3', 9, report(9))).rejects.toMatchObject({ code: 'version-not-found' })
    await expect(getSelfTestResult('wf_gone', 1)).resolves.toBeUndefined()
  })
})

describe('trial runs per version', () => {
  test('appended oldest first, upserted by runId (the answer rewrites the same record)', async () => {
    await importWorkflow(doc('wf_tr', 1), { source: 'recording' })
    await recordTrialRun('wf_tr', 1, trial('run-1'))
    await recordTrialRun('wf_tr', 1, trial('run-2', { inputs: { month: '2026-11' } }))
    await recordTrialRun('wf_tr', 1, trial('run-1', { confirmation: 'confirmed', answeredAt: '2026-12-10T08:05:00.000Z' }))
    const trials = await loadTrialRuns('wf_tr', 1)
    expect(trials.map((record) => record.runId)).toEqual(['run-1', 'run-2'])
    expect(trials[0]?.confirmation).toBe('confirmed')
    expect(trials[1]?.inputs).toEqual({ month: '2026-11' })
    expect(await loadTrialRuns('wf_tr', 2)).toEqual([])
  })
})

describe('the "no other items" answer and effect confirmations', () => {
  test('the answer stamps when it was recorded', async () => {
    await importWorkflow(doc('wf_no', 1), { source: 'recording' })
    await setNoOtherItems('wf_no', 1)
    expect((await loadVersionEvidence('wf_no', 1))?.noOtherItems?.at).toBeTypeOf('string')
  })

  test('effect confirmations union-accumulate (one tap per step)', async () => {
    await importWorkflow(doc('wf_fx', 1), { source: 'recording' })
    await setEffectConfirmations('wf_fx', 1, ['hand-step'])
    await setEffectConfirmations('wf_fx', 1, ['ai-step', 'hand-step'])
    expect(await loadEffectConfirmations('wf_fx', 1)).toEqual(['hand-step', 'ai-step'])
    expect(await loadEffectConfirmations('wf_fx', 2)).toEqual([])
  })
})

describe('decision 5: a new version starts with NO evidence', () => {
  test('evidence on one version never leaks to another', async () => {
    await importWorkflow(doc('wf_iso', 1), { source: 'recording' })
    await setSelfTestResult('wf_iso', 1, report(1))
    await recordTrialRun('wf_iso', 1, trial('run-1'))
    await setNoOtherItems('wf_iso', 1)
    await setEffectConfirmations('wf_iso', 1, ['s1'])
    // A new version arrives: no evidence at all.
    await importWorkflow(doc('wf_iso', 2), { source: 'recording' })
    expect(await loadVersionEvidence('wf_iso', 2)).toBeUndefined()
    // ...and version 1 keeps everything.
    const evidence = await loadVersionEvidence('wf_iso', 1)
    expect(evidence?.selfTest?.passed).toBe(true)
    expect(evidence?.trials).toHaveLength(1)
    expect(evidence?.noOtherItems?.at).toBeTypeOf('string')
    expect(evidence?.effectConfirmedStepIds).toEqual(['s1'])
  })

  test('re-importing the SAME version resets its evidence (the criteria describe the document)', async () => {
    await importWorkflow(doc('wf_reset', 1), { source: 'recording' })
    await setSelfTestResult('wf_reset', 1, report(1))
    await importWorkflow(doc('wf_reset', 1), { source: 'import' })
    expect(await loadVersionEvidence('wf_reset', 1)).toBeUndefined()
  })
})
