/**
 * add-workflow-memory task 5.2: the panel's edits of memory — set, reset,
 * clear and save again — and their refusal while a run is unfinished.
 */

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createRunState } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../../lib/storage'
import { addWaitingRun, enqueueRun } from '../../lib/stores'
import { makeQueueEntry } from '../../host/queue'
import { loadCollection, loadWorkflowMemory } from '../../host/memoryStore'
import { clearCollection, loadMemorySnapshot, resetRememberedValue, saveCollectionAgain, setRememberedValue } from './memory-store-access'

const WF = 'wf_collect'
const NOW = new Date('2026-12-15T08:00:00.000Z')

let driver: MemoryDriver

beforeEach(async () => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  await driver.set('workflowMemory', {
    [WF]: { values: { page: { value: '8', type: 'number', setBy: 'run', at: '2026-12-10T08:00:00.000Z' } }, collections: ['save'] },
  })
  await driver.set(`collection:${WF}:save`, {
    columns: ['Name', 'Link'],
    rows: [['Anvil', 'https://shop.example/anvil']],
    file: 'WebChores/products.csv',
    separator: 'comma',
    updatedAt: '2026-12-10T08:00:00.000Z',
  })
})

describe('editing memory', () => {
  test('setting the value changes what the next run uses (8 → 5)', async () => {
    expect(await setRememberedValue(WF, 'page', 'number', '5', NOW)).toEqual({ ok: true })
    const stored = (await loadWorkflowMemory(WF)).values.page
    expect(stored).toMatchObject({ value: '5', setBy: 'user' })
  })

  test('a value that is not a number is refused and nothing changes', async () => {
    expect((await setRememberedValue(WF, 'page', 'number', 'five', NOW)).ok).toBe(false)
    expect((await loadWorkflowMemory(WF)).values.page?.value).toBe('8')
  })

  test('reset removes the stored value so the next run starts from the default', async () => {
    expect(await resetRememberedValue(WF, 'page')).toEqual({ ok: true })
    expect((await loadWorkflowMemory(WF)).values.page).toBeUndefined()
  })

  test('clearing empties the collection and its key; the file is not touched', async () => {
    expect(await clearCollection(WF, 'save')).toEqual({ ok: true })
    expect(await loadCollection(WF, 'save')).toBeUndefined()
    expect((await loadWorkflowMemory(WF)).collections).toEqual([])
    expect((await loadMemorySnapshot(WF)).collections).toEqual([])
  })

  test('save again hands the saved name and CSV bytes to the downloader', async () => {
    const urls: string[] = []
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:csv', revokeObjectURL: (url: string) => urls.push(url) })
    const seen: string[] = []
    const result = await saveCollectionAgain(WF, 'save', async (url, filename) => {
      seen.push(`${url} ${filename}`)
    })
    expect(result).toEqual({ ok: true })
    expect(seen).toEqual(['blob:csv WebChores/products.csv'])
    vi.unstubAllGlobals()
  })
})

describe('refused while a run is unfinished', () => {
  test('a queued run blocks every edit', async () => {
    await enqueueRun(makeQueueEntry({ runId: 'r1', workflowId: WF, version: 1, occurrence: null, trigger: 'on-demand', resolvedInputs: {}, now: NOW }))
    for (const result of [await setRememberedValue(WF, 'page', 'number', '5', NOW), await resetRememberedValue(WF, 'page'), await clearCollection(WF, 'save')]) {
      expect(result.ok).toBe(false)
    }
    expect((await loadWorkflowMemory(WF)).values.page?.value).toBe('8')
    expect(await loadCollection(WF, 'save')).toBeDefined()
  })

  test('a waiting run blocks edits too', async () => {
    await addWaitingRun({ ...createRunState({ runId: 'r2', workflowId: WF, trigger: 'on-demand', startedAtDueRef: `${WF}@on-demand:x` }), status: 'sign-in-requested' })
    expect((await clearCollection(WF, 'save')).ok).toBe(false)
  })

  test('a trial in the queue does not block', async () => {
    await enqueueRun({ ...makeQueueEntry({ runId: 'r3', workflowId: WF, version: 1, occurrence: null, trigger: 'on-demand', resolvedInputs: {}, now: NOW }), trial: { version: 1 } })
    expect((await resetRememberedValue(WF, 'page')).ok).toBe(true)
  })

  test('another workflow\'s run does not block', async () => {
    await enqueueRun(makeQueueEntry({ runId: 'r4', workflowId: 'wf_other', version: 1, occurrence: null, trigger: 'on-demand', resolvedInputs: {}, now: NOW }))
    expect((await resetRememberedValue(WF, 'page')).ok).toBe(true)
  })
})
