/**
 * Tests for `deleteWorkflowRecord` (add-recorder task 4.5, design decision
 * 12: recordings are deleted WITH their workflow). Run against the
 * MemoryDriver exclusively, like stores.test.ts. The recorder storage keys
 * ('recordings', 'recorderMappings') are seeded the way the recorder store
 * (parallel task group) lays them out: workflowId-keyed records.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from './storage'
import { deleteWorkflowRecord, importWorkflow, loadWorkflows } from './stores'

function rawDoc(id: string): Record<string, unknown> {
  return {
    id,
    schema: '1.0',
    version: 1,
    name: `Workflow ${id}`,
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: 'https://portal.supplier.example/statements',
        expect: { textVisible: 'Statements' },
      },
    ],
  }
}

function makeDoc(id: string): WorkflowDocument {
  const raw = rawDoc(id)
  const result = validateWorkflow(raw)
  expect(result.ok, `fixture doc must validate: ${JSON.stringify(result.ok ? [] : result.errors)}`).toBe(true)
  return workflowDocumentSchema.parse(raw)
}

/** Recording-document bodies: the deletion must not care about their inner shape. */
function recordingBody(workflowId: string): Record<string, unknown> {
  return {
    kind: 'recording',
    schema: '1.0',
    id: `rec_${workflowId}`,
    workflowId,
    name: `Recording ${workflowId}`,
    capturedAt: '2026-03-01T10:00:00.000Z',
    domains: ['portal.supplier.example'],
    inputs: {},
    steps: [],
  }
}

const KEYS = { workflows: 'workflows', recordings: 'recordings', recorderMappings: 'recorderMappings' }

let driver: MemoryDriver

async function seed(): Promise<void> {
  await importWorkflow(makeDoc('wf_a'))
  await importWorkflow(makeDoc('wf_b'))
  await driver.set(KEYS.recordings, {
    wf_a: recordingBody('wf_a'),
    wf_b: recordingBody('wf_b'),
  })
  // workflowId → placeholder name → captured value (the mapping store's shape).
  await driver.set(KEYS.recorderMappings, {
    wf_a: { month_1: { value: '2026-02', type: 'month' }, v2: { value: 'secret-ish', type: 'text' } },
    wf_b: { month_1: { value: '2026-03', type: 'month' } },
  })
}

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
})

describe('deleteWorkflowRecord', () => {
  test('removes the workflow, its recording AND its mapping entry; other workflows untouched', async () => {
    await seed()

    await deleteWorkflowRecord('wf_a')

    const workflows = await loadWorkflows()
    expect(workflows.wf_a).toBeUndefined()
    expect(workflows.wf_b).toBeDefined()

    const recordings = await driver.get<Record<string, unknown>>(KEYS.recordings)
    expect(recordings?.wf_a).toBeUndefined()
    expect(recordings?.wf_b).toBeDefined()

    // The stored values die with the recording (design decision 6/12) —
    // wf_a's mapping entries are gone, wf_b's stay.
    const mappings = await driver.get<Record<string, unknown>>(KEYS.recorderMappings)
    expect(mappings?.wf_a).toBeUndefined()
    expect(mappings?.wf_b).toBeDefined()
  })

  test('a workflow without a recording still deletes (the recorder keys are left alone)', async () => {
    await importWorkflow(makeDoc('wf_solo'))
    await driver.set(KEYS.recordings, { wf_other: recordingBody('wf_other') })

    await deleteWorkflowRecord('wf_solo')

    expect((await loadWorkflows()).wf_solo).toBeUndefined()
    const recordings = await driver.get<Record<string, unknown>>(KEYS.recordings)
    expect(recordings?.wf_other).toBeDefined()
  })

  test('an unknown workflow refuses with the usual store error and changes nothing', async () => {
    await seed()
    await expect(deleteWorkflowRecord('wf_missing')).rejects.toMatchObject({ code: 'workflow-not-found' })

    // Nothing was touched.
    expect(Object.keys(await loadWorkflows()).sort()).toEqual(['wf_a', 'wf_b'])
    const recordings = await driver.get<Record<string, unknown>>(KEYS.recordings)
    expect(Object.keys(recordings ?? {}).sort()).toEqual(['wf_a', 'wf_b'])
    const mappings = await driver.get<Record<string, unknown>>(KEYS.recorderMappings)
    expect(Object.keys(mappings ?? {}).sort()).toEqual(['wf_a', 'wf_b'])
  })
})
