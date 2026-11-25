import { describe, expect, test } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { PRECHECK_CODES, SUPPORTED_STEP_TYPES_V1, prechecks } from './precheck'
import { RESOLVED_INPUTS, SITE, makeDoc, makeSteps } from './testSupport'
const OK_OPTS = {
  supportedStepTypes: SUPPORTED_STEP_TYPES_V1,
  succeededKeys: new Set<string>(),
  resolvedInputs: RESOLVED_INPUTS,
}

describe('SUPPORTED_STEP_TYPES_V1', () => {
  test('is the v1 vocabulary minus compare', () => {
    expect(SUPPORTED_STEP_TYPES_V1).not.toContain('compare')
    expect(SUPPORTED_STEP_TYPES_V1).toContain('navigate')
    expect(SUPPORTED_STEP_TYPES_V1).toContain('transform')
    expect(SUPPORTED_STEP_TYPES_V1).toContain('extract')
    expect(SUPPORTED_STEP_TYPES_V1).toHaveLength(15)
  })
})

describe('prechecks', () => {
  test('a supported document passes', () => {
    expect(prechecks(makeDoc(), OK_OPTS)).toEqual({ kind: 'ok' })
  })

  test('a compare step is refused, naming the step', () => {
    const base = makeDoc(makeSteps())
    // `compare` is part of the schema union (structurally valid for forward
    // compatibility); the interpreter refuses it before the first step.
    const doc: WorkflowDocument = { ...base, steps: [...base.steps, { id: 'cmp', type: 'compare' }] }
    const result = prechecks(doc, OK_OPTS)
    expect(result.kind).toBe('refused')
    if (result.kind !== 'refused') return
    expect(result.refusals).toHaveLength(1)
    expect(result.refusals[0]?.code).toBe(PRECHECK_CODES.STEP_TYPE_REJECTED)
    expect(result.refusals[0]?.stepId).toBe('cmp')
    expect(result.refusals[0]?.message).toContain('compare')
  })

  test('a write effect is refused, naming the step', () => {
    const base = makeDoc(makeSteps())
    const doc: WorkflowDocument = {
      ...base,
      steps: [
        ...base.steps,
        {
          id: 'w',
          type: 'click',
          effect: 'write',
          target: { locators: ['role=button'] },
          expect: { textVisible: 'Saved' },
        },
      ],
    }
    const result = prechecks(doc, OK_OPTS)
    expect(result.kind).toBe('refused')
    if (result.kind !== 'refused') return
    expect(result.refusals[0]?.code).toBe(PRECHECK_CODES.WRITE_STEP_REFUSED)
    expect(result.refusals[0]?.stepId).toBe('w')
    expect(result.refusals[0]?.message).toContain('"w"')
  })

  test('permissions.writes: true is refused', () => {
    const base = makeDoc()
    // Defence-in-depth check for documents that the validator would have
    // rejected before approval; cast on purpose.
    const doc = {
      ...base,
      permissions: { domains: [SITE], writes: true },
    } as unknown as WorkflowDocument
    const result = prechecks(doc, OK_OPTS)
    expect(result.kind).toBe('refused')
    if (result.kind !== 'refused') return
    expect(result.refusals[0]?.code).toBe(PRECHECK_CODES.WRITES_FORBIDDEN)
  })

  test('a required input without a resolved value is refused', () => {
    const result = prechecks(makeDoc(), { ...OK_OPTS, resolvedInputs: {} })
    expect(result.kind).toBe('refused')
    if (result.kind !== 'refused') return
    expect(result.refusals[0]?.code).toBe(PRECHECK_CODES.INPUT_REQUIRED)
    expect(result.refusals[0]?.message).toContain('month_input')
  })

  test('an idempotency key that already succeeded is a skipped-duplicate, not an error', () => {
    const result = prechecks(makeDoc(), {
      ...OK_OPTS,
      succeededKeys: new Set(['wf-statements:2026-02']),
      idempotencyKey: 'wf-statements:2026-02',
    })
    expect(result).toEqual({ kind: 'skipped-duplicate', idempotencyKey: 'wf-statements:2026-02' })
  })

  test('an idempotency key not in the succeeded set runs', () => {
    const result = prechecks(makeDoc(), {
      ...OK_OPTS,
      succeededKeys: new Set(['wf-statements:2026-01']),
      idempotencyKey: 'wf-statements:2026-02',
    })
    expect(result).toEqual({ kind: 'ok' })
  })

  test('refusals win over the duplicate check', () => {
    const base = makeDoc(makeSteps())
    const doc: WorkflowDocument = { ...base, steps: [...base.steps, { id: 'cmp', type: 'compare' }] }
    const result = prechecks(doc, { ...OK_OPTS, succeededKeys: new Set(['k']), idempotencyKey: 'k' })
    expect(result.kind).toBe('refused')
  })

  test('refusals collect every offending step', () => {
    const base = makeDoc(makeSteps())
    const doc: WorkflowDocument = {
      ...base,
      steps: [
        { id: 'cmp1', type: 'compare' },
        { id: 'cmp2', type: 'compare' },
      ],
    }
    const result = prechecks(doc, OK_OPTS)
    if (result.kind !== 'refused') {
      expect.unreachable('expected refusals')
      return
    }
    expect(result.refusals.map((r) => r.stepId)).toEqual(['cmp1', 'cmp2'])
  })
})
