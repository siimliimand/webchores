// @vitest-environment jsdom
/**
 * add-workflow-memory task 5.2 (component): the workflow page's memory
 * section shows the next value and the collection, lets the user set a
 * value, clear after a confirmation, and is disabled while a run is
 * unfinished.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { MemorySection, type MemoryAccess } from './MemorySection'
import type { MemorySnapshot } from '../memory-logic'

function makeDoc(): WorkflowDocument {
  const raw = {
    id: 'wf_collect',
    schema: '1.0',
    version: 1,
    name: 'Collect products',
    kind: 'fetch',
    permissions: { domains: ['shop.example'], writes: false },
    inputs: { page: { type: 'number', default: 1, remember: { add: 1 } } },
    steps: [
      { id: 'open', type: 'navigate', url: 'https://shop.example/products?page={{page}}', expect: { textVisible: 'Products' } },
      { id: 'read', type: 'extract', set: 'products', target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } }, expect: { textVisible: 'Products' } },
      { id: 'save', type: 'collect', source: 'products', columns: [{ name: 'Name', locators: ['role=heading'] }], saveAs: 'WebChores/products.csv' },
    ],
  }
  if (!validateWorkflow(raw).ok) throw new Error('fixture must validate')
  return workflowDocumentSchema.parse(raw)
}

const HELD: MemorySnapshot = {
  values: { page: { value: '8', type: 'number', setBy: 'run', at: '2026-12-10T08:00:00.000Z' } },
  collections: [{ stepId: 'save', rows: 100, bytes: 4000, updatedAt: '2026-12-10T08:00:00.000Z', file: 'WebChores/products.csv' }],
}

function access(overrides: Partial<MemoryAccess> = {}): MemoryAccess {
  return {
    loadDoc: async () => makeDoc(),
    load: async () => HELD,
    setValue: vi.fn(async () => ({ ok: true as const })),
    resetValue: vi.fn(async () => ({ ok: true as const })),
    clear: vi.fn(async () => ({ ok: true as const })),
    saveAgain: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  }
}

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function render(ui: React.ReactElement): Promise<void> {
  await act(async () => {
    root.render(ui)
    await Promise.resolve()
    await Promise.resolve()
  })
}

function button(text: string): HTMLButtonElement {
  const found = Array.from(container.querySelectorAll('button')).find((candidate) => candidate.textContent?.includes(text))
  if (found === undefined) throw new Error(`button "${text}" should render`)
  return found
}

async function click(text: string): Promise<void> {
  await act(async () => {
    button(text).click()
    await Promise.resolve()
  })
}

describe('the memory section', () => {
  test('shows the next value, the file, its count and the lost-edits note', async () => {
    await render(<MemorySection workflowId="wf_collect" version={1} runUnfinished={false} access={access()} />)
    expect(container.querySelector('[data-memory-next="page"]')?.textContent).toBe('8')
    expect(container.textContent).toContain('WebChores/products.csv')
    expect(container.textContent).toContain('100 rows')
    expect(container.textContent).toContain('changes you make in it are lost')
  })

  test('set value sends the typed text and reloads', async () => {
    const memory = access()
    await render(<MemorySection workflowId="wf_collect" version={1} runUnfinished={false} access={memory} />)
    await click('Set value')
    const input = container.querySelector<HTMLInputElement>('input[aria-label="New value for page"]')
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '5')
      input?.dispatchEvent(new Event('input', { bubbles: true }))
      await Promise.resolve()
    })
    await click('Save value')
    expect(memory.setValue).toHaveBeenCalledWith('wf_collect', 'page', 'number', '5')
  })

  test('clearing asks first, and says the file stays and the next run replaces it', async () => {
    const memory = access()
    await render(<MemorySection workflowId="wf_collect" version={1} runUnfinished={false} access={memory} />)
    await click('Clear')
    expect(memory.clear).not.toHaveBeenCalled()
    expect(container.textContent).toContain('Clear 100 rows?')
    await click('Yes, clear')
    expect(memory.clear).toHaveBeenCalledWith('wf_collect', 'save')
    expect(container.textContent).toContain('the next run will replace that file')
  })

  test('every action is disabled while a run is unfinished', async () => {
    await render(<MemorySection workflowId="wf_collect" version={1} runUnfinished={true} access={access()} />)
    expect(container.textContent).toContain('not finished')
    for (const label of ['Set value', 'Start again', 'Save file again', 'Clear']) expect(button(label).disabled).toBe(true)
  })

  test('a refused edit shows the reason', async () => {
    const memory = access({ clear: vi.fn(async () => ({ ok: false as const, error: 'A run of this workflow is not finished, so memory cannot be changed now.' })) })
    await render(<MemorySection workflowId="wf_collect" version={1} runUnfinished={false} access={memory} />)
    await click('Clear')
    await click('Yes, clear')
    expect(container.textContent).toContain('cannot be changed now')
  })

  test('a workflow without memory renders nothing', async () => {
    const plain = workflowDocumentSchema.parse({
      id: 'wf_plain',
      schema: '1.0',
      version: 1,
      name: 'Plain',
      kind: 'fetch',
      permissions: { domains: ['shop.example'], writes: false },
      inputs: {},
      steps: [{ id: 'open', type: 'navigate', url: 'https://shop.example/', expect: { textVisible: 'Shop' } }],
    })
    await render(<MemorySection workflowId="wf_plain" version={1} runUnfinished={false} access={access({ loadDoc: async () => plain })} />)
    expect(container.textContent).toBe('')
  })
})
