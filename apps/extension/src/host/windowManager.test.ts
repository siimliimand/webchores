/**
 * Automation window manager tests (task 4.5): the singleton window, the
 * persisted tab registry, liveness via tabs/windows errors only, and
 * raiseWindow (exposed, never called from the run flow).
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { createWindowManager } from './windowManager'
import { FakeWindowsTabs } from './fakes'
import { MemoryDriver, setStorageDriver } from '../lib/storage'

let browser: FakeWindowsTabs
let driver: MemoryDriver

beforeEach(() => {
  driver = new MemoryDriver()
  setStorageDriver(driver)
  browser = new FakeWindowsTabs()
})

function manager(): ReturnType<typeof createWindowManager> {
  return createWindowManager({ windows: browser.windowsDep, tabs: browser.tabsDep })
}

describe('ensureAutomationWindow', () => {
  test('creates ONE unfocused normal window at about:blank and persists its id', async () => {
    const wm = manager()
    const windowId = await wm.ensureAutomationWindow()

    expect(browser.createdWindows).toEqual([{ focused: false, type: 'normal', url: 'about:blank' }])
    expect(await driver.get('automationWindow')).toEqual({ windowId })

    const again = await wm.ensureAutomationWindow()
    expect(again).toBe(windowId)
    expect(browser.createdWindows).toHaveLength(1) // reused, not recreated
  })

  test('the window is as large as the one the user is in, at the same place, and still unfocused', async () => {
    browser.lastFocused = { left: 0, top: 27, width: 1920, height: 1053 }
    await manager().ensureAutomationWindow()

    expect(browser.createdWindows).toEqual([{ focused: false, type: 'normal', url: 'about:blank', left: 0, top: 27, width: 1920, height: 1053 }])
  })

  test('a size Chrome refuses still opens a window', async () => {
    browser.lastFocused = { left: -5000, top: 0, width: 800, height: 600 }
    const create = browser.windowsDep.create
    const windows = { ...browser.windowsDep, create: async (data: Parameters<typeof create>[0]) => { if (data.width !== undefined) throw new Error('Invalid value for bounds.'); return create(data) } }
    await createWindowManager({ windows, tabs: browser.tabsDep }).ensureAutomationWindow()

    expect(browser.createdWindows).toEqual([{ focused: false, type: 'normal', url: 'about:blank' }])
  })

  test('rediscovers (or recreates) the persisted window after a worker restart', async () => {
    const first = manager()
    const windowId = await first.ensureAutomationWindow()
    await first.openTab('https://portal.supplier.example/statements', 'run-1')

    // The service worker restarted; chrome did NOT (same browser, same storage).
    const revived = manager()
    expect(await revived.ensureAutomationWindow()).toBe(windowId)

    // The user closed the automation window meanwhile: recreate + re-persist.
    browser.closeWindow(windowId)
    const recreated = await revived.ensureAutomationWindow()
    expect(recreated).not.toBe(windowId)
    expect(await driver.get('automationWindow')).toEqual({ windowId: recreated })
  })
})

describe('the tab registry', () => {
  test('openTab creates the tab IN the automation window, inactive, and registers it', async () => {
    const wm = manager()
    const windowId = await wm.ensureAutomationWindow()
    const tabId = await wm.openTab('https://portal.supplier.example/statements', 'run-9')

    expect(browser.createdTabs).toEqual([{ windowId, url: 'https://portal.supplier.example/statements', active: false }])
    expect(await driver.get('automationTabs')).toEqual([{ runId: 'run-9', tabId }])
    expect(await wm.tabAlive('run-9')).toBe(true)
  })

  test('tabAlive is false for unknown runs, closed tabs and closed windows', async () => {
    const wm = manager()
    expect(await wm.tabAlive('run-none')).toBe(false)

    const tabId = await wm.openTab('https://portal.supplier.example/a', 'run-x')
    const windowId = (await browser.tabsDep.get(tabId)).windowId

    browser.closeTab(tabId)
    expect(await wm.tabAlive('run-x')).toBe(false)

    // A fresh tab whose WINDOW is gone is not alive either (no tabs
    // permission needed: liveness reads tabs.get/windows.get errors only).
    const tabId2 = await wm.openTab('https://portal.supplier.example/b', 'run-y')
    expect(await wm.tabAlive('run-y')).toBe(true)
    browser.closeWindow(windowId)
    expect(await wm.tabAlive('run-y')).toBe(false)
    expect(tabId2).not.toBe(tabId)
  })

  test('forgetRun drops the registry entry; removeTab returns the run and cleans up', async () => {
    const wm = manager()
    const tabId = await wm.openTab('https://portal.supplier.example/a', 'run-term')
    const otherTabId = await wm.openTab('https://portal.supplier.example/b', 'run-other')

    await wm.forgetRun('run-term')
    expect(await wm.tabAlive('run-term')).toBe(false)
    expect(await wm.tabAlive('run-other')).toBe(true)

    expect(await wm.removeTab(999)).toBeNull()
    expect(await wm.removeTab(tabId)).toBeNull() // run-term was already forgotten
    expect(await wm.removeTab(otherTabId)).toBe('run-other')
    expect(await driver.get('automationTabs')).toEqual([])
  })

  test('raiseWindow focuses + restores via windows.update; false when no window is known', async () => {
    const wm = manager()
    expect(await wm.raiseWindow()).toBe(false) // nothing created yet
    expect(browser.updates).toHaveLength(0)

    const windowId = await wm.ensureAutomationWindow()
    expect(await wm.raiseWindow()).toBe(true)
    expect(browser.updates).toEqual([{ windowId, updateInfo: { focused: true, state: 'normal' } }])
  })

  test('runIdsForTab maps a registered tab back to its run(s) (sign-in observation, task 6.4)', async () => {
    const wm = manager()
    const tabId = await wm.openTab('https://portal.supplier.example/a', 'run-wait')
    expect(await wm.runIdsForTab(tabId)).toEqual(['run-wait'])
    expect(await wm.runIdsForTab(9999)).toEqual([]) // unknown tab
    await wm.forgetRun('run-wait')
    expect(await wm.runIdsForTab(tabId)).toEqual([])
  })

  test('closeRunTab forgets the entry BEFORE closing (tabs.onRemoved reads no run) and closes the tab', async () => {
    const wm = manager()
    const tabId = await wm.openTab('https://portal.supplier.example/a', 'run-exp')
    expect(await wm.closeRunTab('run-exp')).toBe(true)
    expect(await wm.runIdsForTab(tabId)).toEqual([]) // forgotten first
    expect(browser.tabs.has(tabId)).toBe(false) // the tab itself closed
    // A second close (or a close for an unknown run) is an honest false.
    expect(await wm.closeRunTab('run-exp')).toBe(false)
    expect(await wm.closeRunTab('run-unknown')).toBe(false)
  })

  test('closing the last run tab closes the blank tab the window opened with, so the window goes; a waiting run keeps it', async () => {
    let blank = 0
    const wm = createWindowManager({
      windows: {
        ...browser.windowsDep,
        create: async (createData) => {
          const created = await browser.windowsDep.create(createData)
          blank = (await browser.tabsDep.create({ windowId: created.id, url: 'about:blank' })).id
          return { ...created, tabId: blank }
        },
      },
      tabs: browser.tabsDep,
    })
    const first = await wm.openTab('https://portal.supplier.example/a', 'run-1')
    await wm.openTab('https://portal.supplier.example/b', 'run-waiting')
    expect(await wm.closeRunTab('run-1')).toBe(true)
    expect(browser.tabs.has(first)).toBe(false)
    expect(browser.tabs.has(blank)).toBe(true) // another run still holds a tab here

    expect(await wm.closeRunTab('run-waiting')).toBe(true)
    expect(browser.tabs.has(blank)).toBe(false)
    expect(await driver.get('automationWindow')).toBeUndefined()
    await wm.openTab('https://portal.supplier.example/c', 'run-2')
    expect(browser.createdWindows).toHaveLength(2) // the next run opens a new window
  })
})

describe('named tabs (task 4.3 of add-condition-paths-tabs-and-google-files)', () => {
  const URL_A = 'https://portal.supplier.example/a'

  test('a second tab is registered by name, in the same window, and found by name', async () => {
    const wm = manager()
    const windowId = await wm.ensureAutomationWindow()
    const main = await wm.openTab(URL_A, 'run-1')
    const prices = await wm.openTab(URL_A, 'run-1', 'Prices')
    expect(await driver.get('automationTabs')).toEqual([
      { runId: 'run-1', tabId: main },
      { runId: 'run-1', tabId: prices, name: 'Prices' },
    ])
    expect(browser.createdTabs.every((tab) => tab.windowId === windowId && tab.active === false)).toBe(true)
    expect(await wm.tabIdForRun('run-1')).toBe(main)
    expect(await wm.tabIdForRun('run-1', 'Prices')).toBe(prices)
    expect(await wm.tabIdForRun('run-1', 'Nope')).toBeNull()
  })

  test('activating a tab never focuses the window', async () => {
    const wm = manager()
    await wm.openTab(URL_A, 'run-1')
    const prices = await wm.openTab(URL_A, 'run-1', 'Prices')
    expect(await wm.activateTab('run-1', 'Prices')).toBe(true)
    expect(browser.tabUpdates).toEqual([{ tabId: prices, updateInfo: { active: true } }])
    expect(browser.updates).toEqual([]) // no windows.update: not focused, not raised
    expect(await wm.activateTab('run-1', 'Nope')).toBe(false)
  })

  test('a lost second tab makes the run not alive', async () => {
    const wm = manager()
    await wm.openTab(URL_A, 'run-1')
    const prices = await wm.openTab(URL_A, 'run-1', 'Prices')
    expect(await wm.tabAlive('run-1')).toBe(true)
    browser.closeTab(prices)
    expect(await wm.tabAlive('run-1')).toBe(false)
  })

  test('at most five tabs per run', async () => {
    const wm = manager()
    await wm.openTab(URL_A, 'run-1')
    for (const name of ['B', 'C', 'D', 'E']) await wm.openTab(URL_A, 'run-1', name)
    await expect(wm.openTab(URL_A, 'run-1', 'F')).rejects.toThrow(/at most 5/)
  })

  test('closing the run closes every tab and forgets them', async () => {
    const wm = manager()
    const main = await wm.openTab(URL_A, 'run-1')
    const prices = await wm.openTab(URL_A, 'run-1', 'Prices')
    expect(await wm.closeRunTab('run-1')).toBe(true)
    expect(await driver.get('automationTabs')).toEqual([])
    await expect(browser.tabsDep.get(main)).rejects.toThrow()
    await expect(browser.tabsDep.get(prices)).rejects.toThrow()
  })
})
