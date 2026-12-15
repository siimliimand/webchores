/**
 * add-workflow-memory task 3.1: the memory store's pure merge rules and its
 * storage helpers (design decisions 4, 7 and 8).
 */
import { beforeEach, describe, expect, test } from 'vitest'
import type { CollectedRows } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  MAX_COLLECTION_BYTES,
  MAX_COLLECTION_ROWS,
  clearWorkflowMemory,
  collectionRecords,
  collectionStorageKey,
  collectionUsage,
  loadCollection,
  loadMemoryMap,
  memoryWriteSet,
  mergeCollection,
  storedInputValues,
  type StoredCollection,
} from './memoryStore'

const NOW = '2026-12-15T08:00:00.000Z'

function pending(rows: Record<string, string>[], overrides: Partial<CollectedRows> = {}): CollectedRows {
  return {
    stepId: 'save',
    file: 'WebChores/products.csv',
    mode: 'append',
    separator: 'comma',
    columns: ['Name', 'Link'],
    rows,
    ...overrides,
  }
}

function must(result: ReturnType<typeof mergeCollection>) {
  if (!result.ok) throw new Error(`merge failed: ${result.code} (${result.reason})`)
  return result
}

describe('mergeCollection', () => {
  test('rows are added after the stored ones, in order', () => {
    const monday = must(mergeCollection(undefined, pending([{ Name: 'A', Link: '1' }, { Name: 'B', Link: '2' }]), NOW))
    const tuesday = must(mergeCollection(monday.collection, pending([{ Name: 'C', Link: '3' }]), NOW))
    expect(tuesday.collection.rows).toEqual([['A', '1'], ['B', '2'], ['C', '3']])
    expect(tuesday.added).toBe(1)
    expect(tuesday.skipped).toBe(0)
  })

  test('a row with a known key is skipped, also against an earlier row of the same run', () => {
    const first = must(mergeCollection(undefined, pending([{ Name: 'A', Link: '1' }], { key: ['Link'] }), NOW))
    const second = must(
      mergeCollection(
        first.collection,
        pending([{ Name: 'A again', Link: '1' }, { Name: 'B', Link: '2' }, { Name: 'B twice', Link: '2' }], { key: ['Link'] }),
        NOW,
      ),
    )
    expect(second.collection.rows).toEqual([['A', '1'], ['B', '2']])
    expect(second.added).toBe(1)
    expect(second.skipped).toBe(2)
  })

  test('without a key every row is added, duplicates included', () => {
    const merged = must(mergeCollection(undefined, pending([{ Name: 'A', Link: '1' }, { Name: 'A', Link: '1' }]), NOW))
    expect(merged.collection.rows).toHaveLength(2)
  })

  test('a new column comes last and older rows get an empty cell', () => {
    const old = must(mergeCollection(undefined, pending([{ Name: 'A', Link: '1' }]), NOW))
    const next = must(
      mergeCollection(old.collection, pending([{ Name: 'B', Link: '2', Stock: '5' }], { columns: ['Name', 'Link', 'Stock'] }), NOW),
    )
    expect(next.collection.columns).toEqual(['Name', 'Link', 'Stock'])
    expect(next.collection.rows).toEqual([['A', '1', ''], ['B', '2', '5']])
  })

  test('a column the new version dropped keeps its cells and new rows leave them empty', () => {
    const old = must(mergeCollection(undefined, pending([{ Name: 'A', Link: '1' }]), NOW))
    const next = must(mergeCollection(old.collection, pending([{ Name: 'B' }], { columns: ['Name'] }), NOW))
    expect(next.collection.columns).toEqual(['Name', 'Link'])
    expect(next.collection.rows).toEqual([['A', '1'], ['B', '']])
  })

  test('the file and separator follow the latest run', () => {
    const old = must(mergeCollection(undefined, pending([]), NOW))
    const next = must(mergeCollection(old.collection, pending([], { file: 'x.csv', separator: 'semicolon' }), NOW))
    expect(next.collection.file).toBe('x.csv')
    expect(next.collection.separator).toBe('semicolon')
  })

  test('a full collection fails and loses nothing: the stored value is untouched', () => {
    const rows = Array.from({ length: MAX_COLLECTION_ROWS - 20 }, (_, index) => [`n${index}`, `l${index}`])
    const stored: StoredCollection = { columns: ['Name', 'Link'], rows, file: 'a.csv', separator: 'comma', updatedAt: NOW }
    const before = JSON.stringify(stored)
    const result = mergeCollection(stored, pending(Array.from({ length: 50 }, (_, index) => ({ Name: `x${index}`, Link: `y${index}` }))), NOW)
    expect(result).toMatchObject({ ok: false, code: 'COLLECTION_FULL', reason: 'rows' })
    expect(JSON.stringify(stored)).toBe(before)
    expect(stored.rows).toHaveLength(MAX_COLLECTION_ROWS - 20)
  })

  test('the byte limit also fails the merge', () => {
    const big = 'x'.repeat(100_000)
    const stored: StoredCollection = {
      columns: ['Name'],
      rows: Array.from({ length: 20 }, () => [big]),
      file: 'a.csv',
      separator: 'comma',
      updatedAt: NOW,
    }
    const result = mergeCollection(stored, pending([{ Name: big }], { columns: ['Name'] }), NOW)
    expect(stored.rows.length * 100_000).toBeLessThan(MAX_COLLECTION_BYTES)
    expect(result).toMatchObject({ ok: false, reason: 'bytes' })
  })

  test('exactly the row limit still fits', () => {
    const stored: StoredCollection = {
      columns: ['A'],
      rows: Array.from({ length: MAX_COLLECTION_ROWS - 1 }, () => ['x']),
      file: 'a.csv',
      separator: 'comma',
      updatedAt: NOW,
    }
    expect(mergeCollection(stored, pending([{ A: 'y' }], { columns: ['A'] }), NOW).ok).toBe(true)
  })
})

describe('collectionUsage', () => {
  test('warns from 90% of the row limit', () => {
    const rows = (count: number) => ({ rows: Array.from({ length: count }, () => ['x']) })
    expect(collectionUsage(rows(8_999)).nearLimit).toBe(false)
    expect(collectionUsage(rows(9_000)).nearLimit).toBe(true)
  })

  test('warns from 90% of the byte limit', () => {
    const big = 'x'.repeat(Math.ceil((MAX_COLLECTION_BYTES * 0.91) / 10))
    const usage = collectionUsage({ rows: Array.from({ length: 10 }, () => [big]) })
    expect(usage.bytesFraction).toBeGreaterThanOrEqual(0.9)
    expect(usage.nearLimit).toBe(true)
  })
})

describe('storage', () => {
  beforeEach(() => setStorageDriver(new MemoryDriver()))

  const collection: StoredCollection = { columns: ['A'], rows: [['1']], file: 'a.csv', separator: 'comma', updatedAt: NOW }

  test('a commit writes the values and each collection under their own keys', async () => {
    const writes = memoryWriteSet(await loadMemoryMap(), {
      workflowId: 'wf1',
      values: { page: { value: '8', type: 'number' } },
      collections: [{ stepId: 'save', collection }],
      at: NOW,
    })
    expect(Object.keys(writes).sort()).toEqual([collectionStorageKey('wf1', 'save'), 'workflowMemory'])
    expect(writes[collectionStorageKey('wf1', 'save')]).toEqual(collection)
    expect(writes.workflowMemory).toEqual({
      wf1: { values: { page: { value: '8', type: 'number', setBy: 'run', at: NOW } }, collections: ['save'] },
    })
  })

  test('stored values apply only to inputs that are remembered and still of the same type', async () => {
    const { getStorageDriver } = await import('../lib/storage')
    await getStorageDriver().setMany(
      memoryWriteSet(await loadMemoryMap(), {
        workflowId: 'wf1',
        values: { page: { value: '8', type: 'number' }, tag: { value: 'x', type: 'text' } },
        collections: [],
        at: NOW,
      }),
    )
    expect(await storedInputValues('wf1', { page: { type: 'number', remember: { add: 1 } }, tag: { type: 'text' } })).toEqual({ page: '8' })
    // The input became text: memory starts again from the default.
    expect(await storedInputValues('wf1', { page: { type: 'text', remember: { add: 1 } } })).toEqual({})
    expect(await storedInputValues('other', { page: { type: 'number', remember: { add: 1 } } })).toEqual({})
  })

  test('clearing a workflow removes its values and every collection key, and no other workflow', async () => {
    const { getStorageDriver } = await import('../lib/storage')
    const driver = getStorageDriver()
    for (const id of ['wf1', 'wf2']) {
      await driver.setMany(
        memoryWriteSet(await loadMemoryMap(), { workflowId: id, values: { page: { value: '3', type: 'number' } }, collections: [{ stepId: 'save', collection }], at: NOW }),
      )
    }
    await clearWorkflowMemory('wf1')
    expect(await loadCollection('wf1', 'save')).toBeUndefined()
    expect((await loadMemoryMap()).wf1).toBeUndefined()
    expect(await loadCollection('wf2', 'save')).toEqual(collection)
    expect((await loadMemoryMap()).wf2?.values.page?.value).toBe('3')
  })

  test('collectionRecords keys each row by its column', () => {
    expect(collectionRecords({ ...collection, columns: ['A', 'B'], rows: [['1', '2'], ['3']] })).toEqual([
      { A: '1', B: '2' },
      { A: '3', B: '' },
    ])
  })
})
