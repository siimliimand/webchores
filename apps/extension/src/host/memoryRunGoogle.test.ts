/** add-condition-paths-tabs-and-google-files 7.4: a Google collect commits waiting rows, never a file. */
import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState, type RunState } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, getStorageDriver, setStorageDriver } from '../lib/storage'
import { prepareMemoryEnd } from './memoryRun'
import { memoryWriteSet } from './memoryStore'

const doc = {
  id: 'wf', schema: '1.0', version: 1, name: 'n', kind: 'fetch',
  permissions: { domains: ['example.com'], writes: false }, inputs: {},
  steps: [{ id: 'row', type: 'collect', source: 'items', columns: [{ name: 'Title', locators: ['role=heading'] }], key: ['Title'], mode: 'append', onEmpty: 'stop', to: 'google_sheet' }],
} as unknown as WorkflowDocument

function state(rows: Array<Record<string, string>>): RunState {
  return {
    ...createRunState({ runId: 'r1', workflowId: 'wf', workflowVersion: 1, startedAt: '2026-12-16T10:00:00Z', resolvedInputs: {} } as never),
    status: 'succeeded',
    collectPending: [{ stepId: 'row', file: '', separator: 'comma', mode: 'append', columns: ['Title'], key: ['Title'], rows }],
  } as RunState
}
beforeEach(() => setStorageDriver(new MemoryDriver()))

describe('prepareMemoryEnd with a Google destination', () => {
  test('no file is saved; the rows wait in batches with fixed ids', async () => {
    let saved = 0
    let id = 0
    const end = await prepareMemoryEnd(state([{ Title: 'a' }, { Title: 'b' }]), doc, {
      now: () => new Date('2026-12-16T10:00:00Z'),
      saveFile: async () => { saved += 1; throw new Error('must not save') },
      newBatchId: () => `b${++id}`,
    })
    expect(saved).toBe(0)
    expect(end.state.status).toBe('succeeded')
    const waiting = end.commit?.googleWaiting?.[0]?.waiting
    expect(waiting).toMatchObject({ kind: 'google_sheet', marker: 'webchores:wf:row', columns: ['Title'], attempts: 0 })
    expect(waiting?.batches).toEqual([{ batchId: 'b1', rows: [{ Title: 'a' }, { Title: 'b' }] }])
    const writes = memoryWriteSet({}, end.commit!)
    expect(Object.keys(writes)).toContain('googleWaiting:wf:row')
    expect((writes.workflowMemory as Record<string, { googleSteps?: string[] }>).wf?.googleSteps).toEqual(['row'])
  })

  test('a row already collected earlier is not queued again; new rows get a new batch behind the waiting ones', async () => {
    const first = await prepareMemoryEnd(state([{ Title: 'a' }]), doc, { now: () => new Date(), newBatchId: () => 'b1' })
    await getStorageDriver().setMany(memoryWriteSet({}, first.commit!))
    const second = await prepareMemoryEnd(state([{ Title: 'a' }, { Title: 'c' }]), doc, { now: () => new Date(), newBatchId: () => 'b2' })
    expect(second.commit?.googleWaiting?.[0]?.waiting.batches).toEqual([
      { batchId: 'b1', rows: [{ Title: 'a' }] },
      { batchId: 'b2', rows: [{ Title: 'c' }] },
    ])
  })
})

describe('rows of a run that did not succeed (add-nested-repeats-pauses-and-live-rows 6.4, 6.5)', () => {
  const csvDoc = {
    id: 'wf', schema: '1.0', version: 1, name: 'n', kind: 'fetch',
    permissions: { domains: ['example.com'], writes: false }, inputs: {},
    steps: [{ id: 'row', type: 'collect', source: 'items', columns: [{ name: 'Title', locators: ['role=heading'] }], key: ['Title'], mode: 'append', onEmpty: 'stop', saveAs: 'ads.csv' }],
  } as unknown as WorkflowDocument

  test('a failed run still saves the CSV of the items it finished, and the failure stays', async () => {
    const saved: string[] = []
    const base = state([{ Title: 'a' }])
    const failed = { ...base, collectPending: base.collectPending!.map((entry) => ({ ...entry, file: 'ads.csv' })), status: 'failed-and-notified', failure: { code: 'X', message: 'boom' } } as RunState
    const end = await prepareMemoryEnd(failed, csvDoc, { now: () => new Date(), saveFile: async (name) => { saved.push(name); return {} as never } })
    expect(saved).toEqual(['ads.csv'])
    expect(end.state.status).toBe('failed-and-notified')
    expect(end.commit?.collections?.[0]?.collection.rows).toHaveLength(1)
    expect(end.commit?.values).toEqual({})
  })

  test('a failed run whose file cannot be saved keeps its own failure', async () => {
    const failed = { ...state([{ Title: 'a' }]), status: 'failed-and-notified', failure: { code: 'X', message: 'boom' } } as RunState
    const end = await prepareMemoryEnd(failed, csvDoc, { now: () => new Date(), saveFile: async () => { throw new Error('no') } })
    expect(end.state.failure?.code).toBe('X')
    expect(end.commit).toBeUndefined()
  })

  test('a stopped job still queues the finished items\' lines for a Google Doc', async () => {
    const docDoc = { ...doc, steps: [{ id: 'row', type: 'collect', source: 'items', columns: [{ name: 'Title', locators: ['role=heading'] }], key: ['Title'], mode: 'append', onEmpty: 'stop', to: 'google_doc', line: '{{Title}}' }] } as unknown as WorkflowDocument
    const stopped = { ...state([{ Title: 'a' }, { Title: 'b' }]), status: 'stopped-by-user' } as RunState
    const end = await prepareMemoryEnd(stopped, docDoc, { now: () => new Date(), newBatchId: () => 'b1' })
    expect(end.state.status).toBe('stopped-by-user')
    expect(end.commit?.googleWaiting?.[0]?.waiting.batches[0]?.rows).toEqual([{ Title: 'a' }, { Title: 'b' }])
  })

  test('a Sheet step that writes cell by cell queues no end-of-run batch', async () => {
    const live = { ...doc, steps: [{ id: 'row', type: 'collect', values: { Title: 'x' }, to: 'google_sheet', saveAs: 'ads' }] } as unknown as WorkflowDocument
    const end = await prepareMemoryEnd(state([{ Title: 'a' }]), live, { now: () => new Date() })
    expect(end.commit?.googleWaiting).toBeUndefined()
  })
})
