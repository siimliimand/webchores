import { describe, expect, test } from 'vitest'
import { SCHEMA_VERSION, type WorkflowDocument } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'
import { renderWorkflow, describeChange } from './render'
import { diffWorkflows } from './diff'

const row = (extra: Record<string, unknown> = {}) => ({
  id: 'row', type: 'collect', values: { Title: '{{t}}', Price: '{{p}}' }, mode: 'append', key: ['Title'], saveAs: 'Ads', to: 'google_sheet', ...extra,
})
const doc = (collect: unknown): Record<string, unknown> => ({
  id: 'wf_g', schema: SCHEMA_VERSION, version: 1, name: 'Ads', kind: 'fetch',
  permissions: { domains: ['shop.example'], writes: false }, inputs: {},
  steps: [
    { id: 's1', type: 'navigate', url: 'https://shop.example/list', expect: {} },
    { id: 'rt', type: 'extract', set: 't', target: { locators: ['css=h1'] }, expect: {} },
    { id: 'rp', type: 'extract', set: 'p', target: { locators: ['css=.p'] }, expect: {} },
    collect,
  ],
})
const errors = (d: unknown): ValidationIssue[] => {
  const r = validateWorkflow(d)
  return r.ok ? [] : r.errors
}

describe('collect to a Google file (task 7.1)', () => {
  test('a Sheet with number columns validates', () => {
    expect(errors(doc(row({ numbers: ['Price'] })))).toEqual([])
  })
  test('a Doc with a line template validates', () => {
    expect(errors(doc(row({ to: 'google_doc', line: '{{Title}} – {{Price}}' })))).toEqual([])
  })
  test('one file for each run is refused and names the step', () => {
    const found = errors(doc(row({ mode: 'per_run' })))
    expect(found.find((e) => e.code === 'COLLECT_INVALID')?.stepId).toBe('row')
  })
  test('a file id or address in the document is refused', () => {
    expect(errors(doc(row({ fileId: '1AbC' }))).length).toBeGreaterThan(0)
    expect(errors(doc(row({ spreadsheetId: '1AbC' }))).length).toBeGreaterThan(0)
    expect(errors(doc(row({ saveAs: 'https://docs.google.com/spreadsheets/d/1AbC' }))).map((e) => e.code)).toContain('COLLECT_INVALID')
  })
  test('line only for a Doc, numbers only for a Sheet and only for columns', () => {
    expect(errors(doc(row({ line: '{{Title}}' }))).map((e) => e.code)).toContain('COLLECT_INVALID')
    expect(errors(doc(row({ numbers: ['Nope'] }))).map((e) => e.code)).toContain('COLLECT_INVALID')
    expect(errors(doc(row({ to: 'google_doc', numbers: ['Price'] }))).map((e) => e.code)).toContain('COLLECT_INVALID')
  })
  test('a line may only use the columns', () => {
    expect(errors(doc(row({ to: 'google_doc', line: '{{Nope}}' }))).map((e) => e.code)).toContain('COLLECT_INVALID')
  })
  test('Google-only fields without a destination are refused', () => {
    expect(errors(doc(row({ to: undefined, saveAs: 'ads.csv', numbers: ['Price'] }))).map((e) => e.code)).toContain('COLLECT_INVALID')
  })
  test('the view names the addition separately, and the diff leads with it', () => {
    const after = doc(row()) as unknown as WorkflowDocument
    const before = doc(row({ to: undefined, saveAs: 'ads.csv' })) as unknown as WorkflowDocument
    expect(renderWorkflow(after).steps[3]).toContain('ADDS TO A GOOGLE FILE')
    expect(renderWorkflow(after).memory.join(' ')).toContain('only at the end of the file')
    const text = diffWorkflows(before, after).map((c) => describeChange(c, after)).join(' ')
    expect(text).toContain('ADDS rows to a Google Sheet')
  })
})

describe('the diff leads with an addition to Google', () => {
  test('before a new site and any other change', () => {
    const before = doc(row({ to: undefined, saveAs: 'ads.csv' })) as unknown as WorkflowDocument
    const after = { ...(doc(row()) as unknown as WorkflowDocument), permissions: { domains: ['shop.example', 'other.example'], writes: false as const } }
    const changes = diffWorkflows(before, after as WorkflowDocument)
    expect(describeChange(changes[0]!, after as WorkflowDocument)).toContain('Google')
    expect(changes[1]?.kind).toBe('site-added')
  })
})
