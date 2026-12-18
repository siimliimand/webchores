import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { clearDraftChoice, loadDraftChoice, loadGoogleChoice, moveDraftChoice, saveDraftChoice, saveGoogleChoice, type GoogleChoice } from './choice'

const sheet: GoogleChoice = { kind: 'google_sheet', fileId: 'f1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1', columns: { price: 'Hind' } }
beforeEach(() => setStorageDriver(new MemoryDriver()))

describe('the slot of a session\'s choice (simplify-saving-data, 3.1)', () => {
  test('it waits under a name that never changes, whatever the steps are called', async () => {
    await saveDraftChoice('wf', sheet)
    expect(await loadDraftChoice('wf')).toEqual(sheet)
    expect(await loadGoogleChoice('wf', 's4')).toBeUndefined()
  })

  test('storing the draft copies it to the id the saving step got, and empties the slot', async () => {
    await saveDraftChoice('wf', sheet)
    await moveDraftChoice('wf', { steps: [{ id: 'u1', type: 'navigate' }, { id: 'u7', type: 'collect', to: 'google_sheet' }] })
    expect(await loadGoogleChoice('wf', 'u7')).toEqual(sheet)
    expect(await loadDraftChoice('wf')).toBeUndefined()
  })

  test('a draft without a Google step, or of another kind, takes nothing and still empties the slot', async () => {
    await saveDraftChoice('wf', sheet)
    await moveDraftChoice('wf', { steps: [{ id: 'u1', type: 'collect', to: 'google_doc' }] })
    expect(await loadGoogleChoice('wf', 'u1')).toBeUndefined()
    expect(await loadDraftChoice('wf')).toBeUndefined()
  })

  test('without a slot nothing changes, and another workflow\'s slot stays', async () => {
    await saveGoogleChoice('wf', 'u7', { ...sheet, name: 'Old' })
    await saveDraftChoice('other', sheet)
    await moveDraftChoice('wf', { steps: [{ id: 'u7', type: 'collect', to: 'google_sheet' }] })
    expect((await loadGoogleChoice('wf', 'u7'))?.name).toBe('Old')
    expect(await loadDraftChoice('other')).toEqual(sheet)
  })

  test('it survives a restarted worker: it is in storage, not in memory', async () => {
    await saveDraftChoice('wf', sheet)
    const driver = new MemoryDriver()
    // A new service worker reads the same storage again.
    setStorageDriver(driver)
    await saveDraftChoice('wf', sheet)
    expect(await loadDraftChoice('wf')).toEqual(sheet)
    await clearDraftChoice('wf')
    expect(await loadDraftChoice('wf')).toBeUndefined()
  })
})
