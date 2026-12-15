import { describe, expect, test } from 'vitest'
import { diffWorkflows } from './diff'
import { evaluateReadiness } from './readiness'
import { describeChange, renderWorkflow } from './render'
import { SCHEMA_VERSION, type WorkflowDocument, type WorkflowStep } from './schema'

/**
 * Plain-language sentences, diff entries and readiness rules for remembered
 * inputs and the collect step (add-workflow-memory task 1.4).
 */

const open: WorkflowStep = {
  id: 'open',
  type: 'navigate',
  url: 'https://shop.example/products?page={{page}}',
  expect: { textVisible: 'Products' },
}
const read: WorkflowStep = {
  id: 'read',
  type: 'extract',
  set: 'products',
  target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } },
  expect: {},
}
const collect: WorkflowStep = {
  id: 'save',
  type: 'collect',
  source: 'products',
  columns: [
    { name: 'Name', locators: ['role=heading'] },
    { name: 'Link', locators: ['role=link'], read: 'link' },
  ],
  key: ['Link'],
  saveAs: 'WebChores/products.csv',
}

const doc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: 'wf_memory',
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'Products page by page',
  kind: 'fetch',
  permissions: { domains: ['shop.example'], writes: false },
  inputs: { page: { type: 'number', default: 1, remember: { add: 1 } } },
  steps: [open, read, collect],
  ...overrides,
})

describe('plain-language view', () => {
  test('a collect step names its rows, columns, key, file and the end of the data', () => {
    const sentence = renderWorkflow(doc()).steps[2]
    expect(sentence).toContain('Read every row of the list that contains "Products"')
    expect(sentence).toContain('"Name", "Link"')
    expect(sentence).toContain('"WebChores/products.csv"')
    expect(sentence).toContain('"Link" is already there')
    expect(sentence).toContain('the run stops and its schedule pauses')
  })

  test('onEmpty accept and per_run change the sentence', () => {
    const accept = renderWorkflow(doc({ steps: [open, read, { ...collect, onEmpty: 'accept' } as WorkflowStep] })).steps[2]
    expect(accept).toContain('tries the same page again')
    const perRun = renderWorkflow(doc({ steps: [open, read, { ...collect, mode: 'per_run' } as WorkflowStep] })).steps[2]
    expect(perRun).toContain('products-YYYY-MM-DD.csv')
  })

  test('values give one row', () => {
    const step: WorkflowStep = { id: 'save', type: 'collect', values: { Price: '{{page}}' }, saveAs: 'p.csv' }
    expect(renderWorkflow(doc({ steps: [open, step] })).steps[1]).toContain('Make one row (Price: "number "page" you pick") and add it to')
  })

  test('memory says what is remembered and that file changes are lost', () => {
    const memory = renderWorkflow(doc()).memory
    expect(memory).toHaveLength(2)
    expect(memory[0]).toContain('Remembers "page" on this computer')
    expect(memory[0]).toContain('grows by 1')
    expect(memory[1]).toContain('changes you make in that file are lost')
  })

  test('a value read from the page and a per-run file are described', () => {
    const memory = renderWorkflow(
      doc({
        inputs: { page: { type: 'text', default: 'A-1', remember: { from: 'lastId' } } },
        steps: [open, read, { ...collect, mode: 'per_run' } as WorkflowStep],
      }),
    ).memory
    expect(memory[0]).toContain('takes the value "lastId" read from the page')
    expect(memory[1]).toContain('never replaced')
  })

  test('a workflow with neither says nothing about memory', () => {
    expect(renderWorkflow(doc({ inputs: {}, steps: [{ ...open, url: 'https://shop.example/' }] })).memory).toEqual([])
  })
})

describe('diff', () => {
  test('turning on memory for an input is one input change with a sentence', () => {
    const before = doc({ inputs: { page: { type: 'number', default: 1 } } })
    const changes = diffWorkflows(before, doc())
    expect(changes).toEqual([
      {
        kind: 'input-changed',
        name: 'page',
        fields: [{ field: 'remember', before: undefined, after: { add: 1 } }],
      },
    ])
    expect(describeChange(changes[0]!, doc())).toContain('it now remembers its value between runs and grows by 1')
  })

  test('a changed key or mode on a collect step reads in plain words', () => {
    const after = doc({ steps: [open, read, { ...collect, key: ['Name'], mode: 'per_run' } as WorkflowStep] })
    const sentence = describeChange(diffWorkflows(doc(), after)[0]!, after)
    expect(sentence).toContain('rows are now recognised by "Name" instead of "Link"')
    expect(sentence).toContain('each run now saves its rows as a new file')
  })

  test('adding a collect step is a step-added with its sentence', () => {
    const before = doc({ steps: [open, read] })
    const changes = diffWorkflows(before, doc())
    expect(changes[0]).toMatchObject({ kind: 'step-added', id: 'save' })
    expect(describeChange(changes[0]!, doc())).toContain('WebChores/products.csv')
  })
})

describe('readiness', () => {
  const evidence = {}
  test('a collect step counts as a defined result', () => {
    const items = evaluateReadiness(doc(), evidence).items
    expect(items.find((item) => item.id === 'results-defined')?.status).toBe('pass')
  })

  test('only remembered inputs call for no trial runs', () => {
    const items = evaluateReadiness(doc(), evidence).items
    expect(items.find((item) => item.id === 'trials-confirmed')?.status).toBe('pass')
  })

  test('an asked input next to a remembered one still calls for trials', () => {
    const withAsked = doc({ inputs: { page: { type: 'number', default: 1, remember: { add: 1 } }, tag: { type: 'text', default: 'x' } } })
    expect(evaluateReadiness(withAsked, evidence).items.find((item) => item.id === 'trials-confirmed')?.status).toBe('missing')
  })
})
