import { describe, expect, test } from 'vitest'
import { effectiveCatchUp, hasRememberedInput } from './catchUp'
import { SCHEMA_VERSION, type WorkflowDocument } from './schema'

/**
 * Derivation cases (design decision 6 of add-offline-aware-scheduling). The
 * whole matrix is structural: no occurrence math involved, so every instant
 * here is decorative.
 */

const doc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: 'wf_catchup',
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'Catch-up derivation',
  kind: 'fetch',
  trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC' },
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} }],
  ...overrides,
})

describe('effectiveCatchUp', () => {
  test('a previous_month input derives each (monthly statement scenario)', () => {
    const result = effectiveCatchUp(doc({ inputs: { month: { type: 'month', default: 'previous_month' } } }))
    expect(result).toBe('each')
  })

  test('no time-relative inputs derive latest', () => {
    const result = effectiveCatchUp(doc({ inputs: { tag: { type: 'text', default: 'overview' } } }))
    expect(result).toBe('latest')
  })

  test('no inputs at all derive latest', () => {
    expect(effectiveCatchUp(doc())).toBe('latest')
  })

  test('a fixed-value input referenced only by the idempotency key still derives latest', () => {
    // The key references the input, but its value is fixed — every missed
    // occurrence would produce the same result, so the derivation (which never
    // looks at idempotencyKey) stays `latest`.
    const result = effectiveCatchUp(
      doc({
        inputs: { account: { type: 'text', default: '4711' } },
        idempotencyKey: 'statement:{{account}}',
      }),
    )
    expect(result).toBe('latest')
  })

  test('several inputs, one time-relative, derive each', () => {
    const result = effectiveCatchUp(
      doc({
        inputs: {
          account: { type: 'text', default: '4711' },
          month: { type: 'month', default: 'previous_month' },
        },
      }),
    )
    expect(result).toBe('each')
  })

  test('an explicit catchUp each wins even without time-relative inputs', () => {
    const result = effectiveCatchUp(
      doc({
        trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', catchUp: 'each' },
      }),
    )
    expect(result).toBe('each')
  })

  test('an explicit catchUp latest wins over a previous_month input', () => {
    const result = effectiveCatchUp(
      doc({
        trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', catchUp: 'latest' },
        inputs: { month: { type: 'month', default: 'previous_month' } },
      }),
    )
    expect(result).toBe('latest')
  })

  test('a workflow without a trigger still derives a stable value from its inputs', () => {
    // A trigger-less workflow never catches up (nothing is ever missed), but
    // the derivation stays a pure function of the declared inputs so callers
    // get a stable answer before a schedule exists.
    expect(effectiveCatchUp(doc({ trigger: undefined }))).toBe('latest')
    expect(
      effectiveCatchUp(doc({ trigger: undefined, inputs: { month: { type: 'month', default: 'previous_month' } } })),
    ).toBe('each')
  })
})

describe('effectiveCatchUp with a remembered input (add-workflow-memory task 1.3)', () => {
  test('a remembered input derives latest even next to a time-relative default', () => {
    const result = effectiveCatchUp(
      doc({
        inputs: {
          month: { type: 'month', default: 'previous_month' },
          page: { type: 'number', default: 1, remember: { add: 1 } },
        },
      }),
    )
    expect(result).toBe('latest')
  })

  test('hasRememberedInput tells remembered inputs from plain ones', () => {
    expect(hasRememberedInput(doc({ inputs: { page: { type: 'number', default: 1, remember: { add: 1 } } } }))).toBe(true)
    expect(hasRememberedInput(doc({ inputs: { page: { type: 'number', default: 1 } } }))).toBe(false)
  })
})
