import { describe, expect, it } from 'vitest'
import { CREATED_TAB_TTL_MS, createTabRegistry } from './openedTabs'

describe('created tab registry', () => {
  it('finds a tab the opener opened after the step started, not before', () => {
    const registry = createTabRegistry(() => 0)
    registry.record({ id: 5, openerTabId: 1, windowId: 9 }, 1_000)
    registry.record({ id: 6, openerTabId: 1, windowId: 9 }, 5_000)
    expect(registry.find({ tabId: 1, windowId: 9 }, 2_000)).toBe(6)
    expect(registry.find({ tabId: 1, windowId: 9 }, 6_000)).toBeNull()
  })

  it('prefers a tab naming the opener, then its window, then any window', () => {
    const registry = createTabRegistry(() => 0)
    registry.record({ id: 7, openerTabId: 4, windowId: 3 }, 5_000)
    expect(registry.find({ tabId: 1, windowId: 9 }, 0)).toBe(7) // Chrome named another tab as opener: still found
    registry.record({ id: 8, openerTabId: 4, windowId: 9 }, 6_000)
    expect(registry.find({ tabId: 1, windowId: 9 }, 0)).toBe(8)
    registry.record({ id: 9, openerTabId: 1, windowId: 3 }, 7_000)
    expect(registry.find({ tabId: 1, windowId: 9 }, 0)).toBe(9)
  })

  it('never answers the opener itself and forgets old records', () => {
    const registry = createTabRegistry(() => 0)
    registry.record({ id: 1, windowId: 9 }, 1_000)
    expect(registry.find({ tabId: 1, windowId: 9 }, 0)).toBeNull()
    registry.record({ id: 6, openerTabId: 1 }, 1_000)
    registry.record({ id: 7, openerTabId: 3 }, 1_000 + CREATED_TAB_TTL_MS + 1)
    expect(registry.find({ tabId: 1 }, 2_000)).toBe(7)
    expect(registry.find({ tabId: 1 }, 0)).toBe(7) // 6 aged out
  })
})
