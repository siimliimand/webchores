import { describe, expect, test } from 'vitest'
import type { WorkflowRecord } from '../../lib/stores'
import { untestedPathsFor, untestedPathsLine } from './readiness-logic'

const doc = {
  id: 'w', schema: '1.0', version: 1, name: 'W', kind: 'fetch', permissions: { domains: ['a.example'], writes: false }, inputs: {},
  steps: [
    { id: 'r', type: 'extract', target: { locators: ['css=a'] }, set: 'p' },
    { id: 'c', type: 'branch', left: '{{p}}', op: '<', right: '5', as: 'number', thenStep: 'y', elseStep: 'n', paths: { then: ['y'], else: ['n'] } },
    { id: 'y', type: 'extract', target: { locators: ['css=b'] }, set: 'y' },
    { id: 'n', type: 'extract', target: { locators: ['css=c'] }, set: 'n' },
  ],
}
const record = (selfTest?: { untestedPaths?: string[] }): WorkflowRecord =>
  ({ workflowId: 'w', versions: { 1: { doc, ...(selfTest !== undefined ? { evidence: { selfTest: { passed: true, ...selfTest } } } : {}) } } }) as unknown as WorkflowRecord

describe('untested paths at approval (add-condition-paths-tabs-and-google-files 3.8)', () => {
  test('without a test run every path is untested', () => {
    expect(untestedPathsFor(record(), 1)).toEqual(['If yes', 'Otherwise'])
  })
  test('with a test run, only the paths it did not take', () => {
    expect(untestedPathsFor(record({ untestedPaths: ['Otherwise'] }), 1)).toEqual(['Otherwise'])
    expect(untestedPathsFor(record({}), 1)).toEqual([])
  })
  test('a workflow without paths names nothing', () => {
    const plain = { workflowId: 'w', versions: { 1: { doc: { ...doc, steps: [doc.steps[0]] } } } } as unknown as WorkflowRecord
    expect(untestedPathsFor(plain, 1)).toEqual([])
  })
  test('the result line names them', () => {
    expect(untestedPathsLine({ untestedPaths: ['Otherwise'] } as never)).toContain('“Otherwise”')
    expect(untestedPathsLine({} as never)).toBeUndefined()
  })
})
