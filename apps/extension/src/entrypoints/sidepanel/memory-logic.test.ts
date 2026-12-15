/**
 * add-workflow-memory tasks 5.1 and 5.2: the approval screen's memory lines
 * (including where a new version continues) and the workflow page's view of
 * remembered values and collections.
 */

import { describe, expect, test } from 'vitest'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import { buildApprovalView } from './approval-logic'
import {
  buildMemoryView,
  collectionWarning,
  EMPTY_MEMORY,
  hasMemoryView,
  memoryContinuationLines,
  validateMemoryValue,
  type MemorySnapshot,
} from './memory-logic'

function makeDoc(opts: { mode?: 'append' | 'per_run'; inputType?: 'number' | 'text' } = {}): WorkflowDocument {
  const raw = {
    id: 'wf_collect',
    schema: '1.0',
    version: 2,
    name: 'Collect products',
    kind: 'fetch',
    permissions: { domains: ['shop.example'], writes: false },
    inputs: {
      page: { type: opts.inputType ?? 'number', default: opts.inputType === 'text' ? '1' : 1, remember: opts.inputType === 'text' ? { from: 'products' } : { add: 1 } },
    },
    steps: [
      { id: 'open', type: 'navigate', url: 'https://shop.example/products?page={{page}}', expect: { textVisible: 'Products' } },
      { id: 'read', type: 'extract', set: 'products', target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } }, expect: { textVisible: 'Products' } },
      {
        id: 'save',
        type: 'collect',
        source: 'products',
        columns: [{ name: 'Name', locators: ['role=heading'] }, { name: 'Link', locators: ['role=link'], read: 'link' }],
        key: ['Link'],
        mode: opts.mode ?? 'append',
        saveAs: 'WebChores/products.csv',
      },
    ],
  }
  const validation = validateWorkflow(raw)
  if (!validation.ok) throw new Error(validation.errors.map((issue) => `${issue.code} ${issue.path}`).join('; '))
  return workflowDocumentSchema.parse(raw)
}

function held(page: string, rows: number, type = 'number'): MemorySnapshot {
  return {
    values: { page: { value: page, type, setBy: 'run', at: '2026-12-10T08:00:00.000Z' } },
    collections: [{ stepId: 'save', rows, bytes: rows * 40, updatedAt: '2026-12-10T08:00:00.000Z', file: 'WebChores/products.csv' }],
  }
}

describe('the approval screen (task 5.1)', () => {
  test('a first approval says what is remembered, the file, the lost edits, and that it starts from the default', () => {
    const lines = buildApprovalView(makeDoc()).memoryLines
    expect(lines.join('\n')).toContain('Remembers "page" on this computer')
    expect(lines.join('\n')).toContain('"WebChores/products.csv" in your Downloads folder')
    expect(lines.join('\n')).toContain('changes you make in that file are lost')
    expect(lines).toContain('"page" starts from 1.')
    expect(lines).toContain('"WebChores/products.csv" starts with an empty collection.')
  })

  test('a later version says it continues from page 8 and keeps the 340 rows', () => {
    const lines = buildApprovalView(makeDoc(), { memory: held('8', 340) }).memoryLines
    expect(lines).toContain('It continues from "page" = 8, where the earlier runs stopped.')
    expect(lines).toContain('It keeps the 340 rows already collected in "WebChores/products.csv".')
  })

  test('an input whose type changed starts again, and says so', () => {
    const lines = buildApprovalView(makeDoc({ inputType: 'text' }), { memory: held('8', 0, 'number') }).memoryLines
    expect(lines).toContain('"page" changed type, so it starts again from 1.')
  })

  test('a workflow restored on another computer starts from the default with an empty collection', () => {
    expect(memoryContinuationLines(makeDoc(), EMPTY_MEMORY)).toEqual(['"page" starts from 1.', '"WebChores/products.csv" starts with an empty collection.'])
  })

  test('a per-run file keeps nothing, so no collection line appears', () => {
    expect(memoryContinuationLines(makeDoc({ mode: 'per_run' }), EMPTY_MEMORY)).toEqual(['"page" starts from 1.'])
  })

  test('a workflow without memory has no memory section', () => {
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
    expect(buildApprovalView(plain).memoryLines).toEqual([])
  })
})

describe('the workflow page (task 5.2)', () => {
  test('shows the next value, and the collection with its count and last change', () => {
    const view = buildMemoryView(makeDoc(), held('8', 340))
    expect(view.values).toEqual([{ name: 'page', type: 'number', stored: true, next: '8' }])
    expect(view.collections[0]?.summary).toBe('340 rows · changed 2026-12-10 08:00 UTC')
    expect(view.collections[0]?.canClear).toBe(true)
    expect(view.collections[0]?.note).toContain('changes you make in it are lost')
  })

  test('without stored memory the next value is the default and nothing can be saved or cleared', () => {
    const view = buildMemoryView(makeDoc(), EMPTY_MEMORY)
    expect(view.values[0]).toMatchObject({ next: '1', stored: false })
    expect(view.collections[0]).toMatchObject({ rows: 0, canSave: false, canClear: false })
    expect(hasMemoryView(view)).toBe(true)
  })

  test('warns from 90% of the row limit, and not before', () => {
    expect(collectionWarning(8_999, 0)).toBeNull()
    expect(collectionWarning(9_000, 0)).toContain('90% full')
    expect(collectionWarning(100, 1_900_000)).toContain('% full')
  })

  test('a typed value must be a number for a number input', () => {
    expect(validateMemoryValue('number', '5')).toEqual({ ok: true, value: '5' })
    expect(validateMemoryValue('number', 'five').ok).toBe(false)
    expect(validateMemoryValue('number', ' ').ok).toBe(false)
    expect(validateMemoryValue('text', 'abc')).toEqual({ ok: true, value: 'abc' })
  })
})
