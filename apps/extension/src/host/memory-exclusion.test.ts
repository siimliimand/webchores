/**
 * add-workflow-memory task 3.5: memory stays on the device. One test per
 * payload builder proving that remembered values and collected rows cannot
 * leave through it even with memory stored, and one proving that deleting the
 * workflow removes them (files already in Downloads are not ours to remove).
 */
import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { deleteWorkflowRecord, importWorkflow, loadWorkflowRecord, loadWorkflows, resolveExportVersion } from '../lib/stores'
import { buildBackupPayload } from './backup-sync'
import { makeDoc } from './fakes'
import { collectionStorageKey, loadCollection, loadMemoryMap, memoryWriteSet, type StoredCollection } from './memoryStore'

const SECRET_ROW = 'Kettle-from-the-page-4711'
const SECRET_VALUE = 'lastId-A-120'

const DOC = {
  id: 'wf_shop',
  schema: '1.0',
  version: 1,
  name: 'Collect products',
  kind: 'fetch',
  permissions: { domains: ['shop.example'], writes: false },
  inputs: { page: { type: 'number', default: 1, remember: { add: 1 } } },
  steps: [
    { id: 's1', type: 'navigate', url: 'https://shop.example/?page={{page}}', expect: { textVisible: 'Products' } },
  ],
}

const COLLECTION: StoredCollection = {
  columns: ['Name'],
  rows: [[SECRET_ROW]],
  file: 'WebChores/products.csv',
  separator: 'comma',
  updatedAt: '2026-12-15T08:00:00.000Z',
}

let driver: MemoryDriver

beforeEach(async () => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  await importWorkflow(makeDoc(DOC))
  await driver.setMany(
    memoryWriteSet(await loadMemoryMap(), {
      workflowId: DOC.id,
      values: { page: { value: SECRET_VALUE, type: 'number' } },
      collections: [{ stepId: 'save', collection: COLLECTION }],
      at: COLLECTION.updatedAt,
    }),
  )
})

describe('memory stays out of what leaves the device', () => {
  test('the backup payload carries the document but no remembered value and no row', async () => {
    const payload = buildBackupPayload(await loadWorkflows(), { ratings: {}, testCases: {}, autonomyStates: {} })
    const serialized = JSON.stringify(payload)
    expect(serialized).toContain('Collect products') // sanity: the workflow flowed through
    expect(serialized).not.toContain(SECRET_ROW)
    expect(serialized).not.toContain(SECRET_VALUE)
    expect(serialized).not.toContain('workflowMemory')
    expect(serialized).not.toContain('collection:')
  })

  test('the exported version document carries the declaration, never the values or rows', async () => {
    const record = await loadWorkflowRecord(DOC.id)
    const version = resolveExportVersion(record!, undefined)
    const doc = record !== undefined && version !== undefined ? record.versions[version]?.doc : undefined
    const serialized = JSON.stringify(doc)
    expect(serialized).toContain('"remember"')
    expect(serialized).not.toContain(SECRET_ROW)
    expect(serialized).not.toContain(SECRET_VALUE)
  })
})

describe('deleting a workflow deletes its memory', () => {
  test('values and every collection are gone, another workflow keeps its own', async () => {
    await importWorkflow(makeDoc({ ...DOC, id: 'wf_other', name: 'Other' }))
    await driver.setMany(
      memoryWriteSet(await loadMemoryMap(), {
        workflowId: 'wf_other',
        values: { page: { value: '3', type: 'number' } },
        collections: [{ stepId: 'save', collection: COLLECTION }],
        at: COLLECTION.updatedAt,
      }),
    )
    expect(await loadCollection(DOC.id, 'save')).toEqual(COLLECTION)

    await deleteWorkflowRecord(DOC.id)

    expect(await loadCollection(DOC.id, 'save')).toBeUndefined()
    expect(await driver.get(collectionStorageKey(DOC.id, 'save'))).toBeUndefined()
    const map = await loadMemoryMap()
    expect(map[DOC.id]).toBeUndefined()
    expect(map.wf_other?.values.page?.value).toBe('3')
    expect(await loadCollection('wf_other', 'save')).toEqual(COLLECTION)
  })

  test('a workflow without memory deletes as before', async () => {
    await importWorkflow(
      makeDoc({
        ...DOC,
        id: 'wf_plain',
        name: 'Plain',
        inputs: {},
        steps: [{ id: 's1', type: 'navigate', url: 'https://shop.example/', expect: { textVisible: 'Products' } }],
      }),
    )
    await deleteWorkflowRecord('wf_plain')
    expect(await loadWorkflowRecord('wf_plain')).toBeUndefined()
  })
})
