// @vitest-environment jsdom
/**
 * add-workflow-memory task 5.3 (component): the trial confirmation shows the
 * rows a collecting workflow would have added, and says the trial saved
 * nothing.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { TrialConfirmCard } from './TrialConfirmCard'
import type { TrialRunRecord } from '../../../lib/stores'

let container: HTMLElement
let root: Root

beforeEach(() => {
  // jsdom has no scrollIntoView; the card scrolls itself into view.
  Element.prototype.scrollIntoView = vi.fn()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('TrialConfirmCard with collected rows', () => {
  test('lists the rows, the count and the file, and says nothing was saved', () => {
    const trial: TrialRunRecord = {
      runId: 'run-1',
      ranAt: '2026-12-15T08:00:00.000Z',
      inputs: { page: '1' },
      succeeded: true,
      confirmation: null,
      collected: [{ file: 'WebChores/products.csv', columns: ['Name'], rows: [{ Name: 'Anvil' }, { Name: 'Bolt' }], total: 2 }],
    }
    act(() => {
      root.render(<TrialConfirmCard trial={trial} busy={false} onConfirm={() => {}} onReject={() => {}} onNoOtherItems={() => {}} />)
    })
    const text = container.textContent ?? ''
    expect(text).toContain('A real run would add 2 rows to "WebChores/products.csv". This trial saved nothing.')
    expect(text).toContain('Name: Anvil')
    expect(text).toContain('Name: Bolt')
  })
})
