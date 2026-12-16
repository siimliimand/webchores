import { describe, expect, test } from 'vitest'
import { diffWorkflows } from './diff'
import { renderWorkflow } from './render'
import { SCHEMA_VERSION, type WorkflowDocument, type WorkflowStep } from './schema'
import { validateWorkflow } from './validate'

const steps: WorkflowStep[] = [
  { id: 'list', type: 'navigate', url: 'https://jobs.example/ads', expect: {} },
  { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 30, pages: { by: 'number', target: ['css=ul.pager'], max: 41 }, steps: ['open', 'kind', 'cond', 'row', 'back'] },
  { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: {} },
  { id: 'kind', type: 'extract', set: 'cond_1', optional: true, target: { locators: ['beside=Töö tüüp'] }, expect: {} },
  { id: 'cond', type: 'branch', left: '{{cond_1}}', op: 'contains', right: 'osaline', ignoreCase: true, thenStep: 'row', elseStep: 'back' },
  { id: 'row', type: 'collect', values: { URL: '{{page_url}}' }, mode: 'append', key: ['URL'], saveAs: 'ads.csv' },
  { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: {} },
]
const doc: WorkflowDocument = {
  id: 'wf_ads',
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'Part-time ads',
  kind: 'fetch',
  permissions: { domains: ['jobs.example'], writes: false },
  inputs: {},
  steps,
}

describe('plain-language view of conditions and pages', () => {
  test('the document of the proposal validates', () => {
    const result = validateWorkflow(doc)
    expect(result.ok ? [] : result.errors).toEqual([])
  })
  test('states the condition, skipped items, pages and limits', () => {
    const text = renderWorkflow(doc).steps.join('\n')
    expect(text).toContain('"Töö tüüp" contains "osaline"')
    expect(text).toContain('ignoring upper and lower case')
    expect(text).toContain('the other items are skipped')
    expect(text).toContain('next number in the pager')
    expect(text).toContain('41 pages')
    expect(text).toContain('At most 30 items on each page (at most 1230 items in all)')
    expect(text).toContain('keeps failing is left out')
  })
  test('says an optional read can stay empty', () => {
    expect(renderWorkflow(doc).steps[3]).toContain('stays empty')
  })
  test('a repeat without a condition or pages says neither', () => {
    const plain = renderWorkflow({ ...doc, steps: steps.filter((s) => s.id !== 'cond').map((s) => (s.id === 'each' && s.type === 'loop' ? { ...s, pages: undefined } : s)) })
    const text = plain.steps.join('\n')
    expect(text).not.toContain('skipped')
    expect(text).not.toContain('result page')
  })
  test('diff reports the new fields', () => {
    const changed: WorkflowDocument = {
      ...doc,
      steps: steps.map((s) => (s.id === 'cond' && s.type === 'branch' ? { ...s, ignoreCase: false } : s.id === 'each' && s.type === 'loop' ? { ...s, pages: { by: 'number', target: ['css=ul.pager'], max: 10 } } : s)),
    }
    const fields = diffWorkflows(doc, changed).flatMap((change) => ('fields' in change ? (change.fields as { field: string }[]).map((f) => f.field) : []))
    expect(fields).toEqual(expect.arrayContaining(['ignoreCase', 'pages']))
  })
})
