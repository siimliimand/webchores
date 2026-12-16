import { describe, expect, test } from 'vitest'
import type { WorkflowDocument } from './schema'
import { tabNeededLater } from './tabs'

const go = (id: string) => ({ id, type: 'navigate', url: 'https://x.example/', expect: {} })
const tab = (id: string, name: string, url?: string) => ({ id, type: 'tab', name, ...(url ? { url } : {}), expect: {} })
const doc = (steps: unknown[]) => ({ steps }) as unknown as WorkflowDocument

describe('tabNeededLater', () => {
  const d = doc([go('a'), tab('o', 'Prices', 'https://x.example/p'), tab('m', 'main'), go('z'), tab('p', 'Prices')])
  test('a later switch to the tab needs it', () => expect(tabNeededLater(d, 3, 'main', 'Prices')).toBe(true))
  test('after the last use it is not needed', () => expect(tabNeededLater(d, 5, 'main', 'Prices')).toBe(false))
  test('opening it again with an address does not need the old one', () => {
    expect(tabNeededLater(doc([go('a'), tab('o', 'Prices', 'https://x.example/p'), go('z')]), 1, 'main', 'Prices')).toBe(false)
  })
  test('page steps in the active tab need it', () => {
    expect(tabNeededLater(doc([go('a'), go('b')]), 1, 'Prices', 'Prices')).toBe(true)
    expect(tabNeededLater(doc([go('a'), go('b')]), 1, 'main', 'Prices')).toBe(false)
  })
  test('a repeat body is run again by the next item', () => {
    const r = doc([go('a'), go('use'), tab('p', 'Prices')])
    expect(tabNeededLater(r, 3, 'main', 'Prices', ['use', 'p'])).toBe(true)
  })
})
