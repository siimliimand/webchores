/**
 * Proves the schema package is usable in the extension context (task 4.1).
 *
 * `@bwa/workflow-schema`'s entry point imports `./config` FIRST, which sets
 * zod's `jitless` before any schema is built (design.md decision 3: extension
 * pages forbid eval/new Function). jitless is a side effect of importing the
 * package, so simply calling `validateWorkflow` here — resolved through the
 * workspace's TS source, bundled exactly like the side panel/background
 * would — exercises the same path the extension uses at runtime.
 */

import { validateWorkflow } from '@bwa/workflow-schema'
import { describe, expect, test } from 'vitest'

const validDoc = {
  id: 'wf_test',
  schema: '1.0',
  version: 1,
  name: 'Download monthly statement',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [
    {
      id: 's1',
      type: 'navigate',
      url: 'https://portal.supplier.example/statements',
      expect: { textVisible: 'Statements' },
      onFail: 'stop',
    },
  ],
}

describe('workflow schema in the extension context', () => {
  test('validateWorkflow runs and accepts a valid document', () => {
    const result = validateWorkflow(validDoc)
    expect(result.ok).toBe(true)
  })

  test('validateWorkflow rejects an invalid document with issues', () => {
    const result = validateWorkflow({ ...validDoc, steps: [] })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(0)
  })
})
