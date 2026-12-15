import { describe, expect, test } from 'vitest'
import { STEP_TYPES, type WorkflowDocument } from '@bwa/workflow-schema'
import { PRECHECK_CODES, SUPPORTED_STEP_TYPES_V1, prechecks } from './precheck'
import { RESOLVED_INPUTS, SITE, makeDoc, makeSteps, makeWatchDoc } from './testSupport'
const OK_OPTS = {
  supportedStepTypes: SUPPORTED_STEP_TYPES_V1,
  succeededKeys: new Set<string>(),
  resolvedInputs: RESOLVED_INPUTS,
}

describe('SUPPORTED_STEP_TYPES_V1', () => {
  test('is the full v1 vocabulary — compare and collect included (add-watch-workflows, add-workflow-memory)', () => {
    expect(SUPPORTED_STEP_TYPES_V1).toEqual([...STEP_TYPES])
    expect(SUPPORTED_STEP_TYPES_V1).toContain('compare')
    expect(SUPPORTED_STEP_TYPES_V1).toContain('navigate')
    expect(SUPPORTED_STEP_TYPES_V1).toContain('extract')
    expect(SUPPORTED_STEP_TYPES_V1).toHaveLength(17)
  })
})

describe('prechecks', () => {
  test('a supported document passes', () => {
    expect(prechecks(makeDoc(), OK_OPTS)).toEqual({ kind: 'ok' })
  })

  test('a valid watch document passes precheck — compare no longer refused (add-watch-workflows)', () => {
    expect(prechecks(makeWatchDoc(), OK_OPTS)).toEqual({ kind: 'ok' })
  })

  test('a step type this build does not implement is refused, naming the step', () => {
    // The interpreter implements every v1 type, so the refusal is pinned
    // through an OLDER build's supported list (forward compatibility: a
    // newer document at an older build is refused before the first step).
    const olderBuild = { ...OK_OPTS, supportedStepTypes: SUPPORTED_STEP_TYPES_V1.filter((type) => type !== 'compare') }
    const result = prechecks(makeWatchDoc(), olderBuild)
    expect(result.kind).toBe('refused')
    if (result.kind !== 'refused') return
    expect(result.refusals).toHaveLength(1)
    expect(result.refusals[0]?.code).toBe(PRECHECK_CODES.STEP_TYPE_REJECTED)
    expect(result.refusals[0]?.stepId).toBe('check_updates')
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
    const olderBuild = { ...OK_OPTS, supportedStepTypes: SUPPORTED_STEP_TYPES_V1.filter((type) => type !== 'compare') }
    const result = prechecks(makeWatchDoc(), { ...olderBuild, succeededKeys: new Set(['k']), idempotencyKey: 'k' })
    expect(result.kind).toBe('refused')
  })

  test('refusals collect every offending step', () => {
    const base = makeWatchDoc()
    const steps = base.steps.map((step) =>
      step.type === 'compare' ? { ...step, id: `${step.id}_2` } : step,
    )
    // Two compare steps are schema-invalid, so this document bypasses the
    // validator on purpose (cast): the gate must name BOTH unsupported steps.
    const doc = { ...base, steps: [steps[2], steps[2]?.id === 'check_updates_2' ? { ...steps[2] } : steps[2]] } as unknown as WorkflowDocument
    const olderBuild = { ...OK_OPTS, supportedStepTypes: SUPPORTED_STEP_TYPES_V1.filter((type) => type !== 'compare') }
    const result = prechecks(doc, olderBuild)
    if (result.kind !== 'refused') {
      expect.unreachable('expected refusals')
      return
    }
    expect(result.refusals.map((r) => r.stepId)).toEqual(['check_updates_2', 'check_updates_2'])
  })
})
