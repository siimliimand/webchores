import { describe, expect, test, vi } from 'vitest'
import { handleIconClick, staysOpenAfterClick } from './iconClick'

describe('a click on the toolbar icon', () => {
  test('opens the panel within the click itself, then tells the open panels', async () => {
    const deps = { openPanel: vi.fn(async () => undefined), tellPanels: vi.fn(async () => undefined) }
    const done = handleIconClick({ id: 7, windowId: 1 }, 1_000, deps)
    expect(deps.openPanel).toHaveBeenCalledWith(1)
    await done
    expect(deps.tellPanels).toHaveBeenCalledWith({ type: 'icon-clicked', windowId: 1, tabId: 7, at: 1_000 })
  })

  test('no panel to tell is not an error', async () => {
    const deps = { openPanel: async () => undefined, tellPanels: async () => Promise.reject(new Error('no receiver')) }
    await expect(handleIconClick({ id: 7, windowId: 1 }, 1_000, deps)).resolves.toBeUndefined()
  })

  test('a further click closes the panel, unless it gave access to a page', () => {
    expect(staysOpenAfterClick({ tabId: 7, readable: false }, { tabId: 7, readable: true })).toBe(true)
    expect(staysOpenAfterClick({ tabId: 6, readable: true }, { tabId: 7, readable: true })).toBe(true)
    expect(staysOpenAfterClick({ tabId: 7, readable: true }, { tabId: 7, readable: true })).toBe(false)
    expect(staysOpenAfterClick({ tabId: 7, readable: false }, { tabId: 7, readable: false })).toBe(false)
  })
})
