import { describe, expect, test } from 'vitest'
import type { RecordingStep } from './recording'
import { SCHEMA_VERSION, type WorkflowStep } from './schema'
import { validateRecording, type ValidationIssue } from './validate'

// Compile-time: every RecordingStep is assignable to its WorkflowStep
// counterpart, so the interpreter consumes recording steps without a
// conversion step (specs/workflow-schema: "without a conversion step between
// formats", design decision 1).
const conversionFree: WorkflowStep[] = [] as RecordingStep[]
void conversionFree

function capture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    url: 'https://portal.supplier.example/invoices',
    mainFrame: true,
    locators: [{ locator: 'role=button[name=Go]', matches: 1 }],
    dataSent: false,
    ...overrides,
  }
}

function baseRecording(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'rec_test',
    kind: 'recording',
    schema: SCHEMA_VERSION,
    workflowId: 'wf_portal_statement',
    name: 'Test recording',
    capturedAt: '2026-12-09T10:00:00.000Z',
    domains: ['portal.supplier.example'],
    inputs: {},
    steps: [],
    ...overrides,
  }
}

function expectRecordingReject(doc: unknown): ValidationIssue[] {
  const result = validateRecording(doc)
  if (result.ok) throw new Error(`expected validation to fail: ${JSON.stringify(result.doc.steps)}`)
  return result.errors
}

function codesOf(doc: unknown): string[] {
  return expectRecordingReject(doc).map((issue) => issue.code)
}

describe('acceptance', () => {
  test('a fully captured recording validates, and the interpreter can consume its steps without conversion', () => {
    const recording = baseRecording({
      inputs: { month_1: { type: 'month', default: 'previous_month' } },
      signInSuspended: true,
      postSignInUrl: 'https://portal.supplier.example/dashboard',
      postSignInTitle: 'Dashboard',
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/invoices', capture: capture() },
        {
          id: 's2',
          type: 'click',
          target: { locators: ['role=button[name=Go]', 'attr:data-test=go', 'css=#go'] },
          capture: capture({
            dataSent: true,
            effectAnswer: 'changes',
            effect: 'read',
            note: 'Opens the statement view',
            screenshot: 'shots/step-2.png',
          }),
        },
        {
          id: 's3',
          type: 'type',
          target: { locators: ['label=Month', 'css=#month'] },
          value: '{{month_1}}',
          capture: capture({
            valueInput: 'month_1',
            a11y: { role: 'textbox', name: 'Month', nearbyText: ['Statement period'] },
          }),
        },
        {
          id: 's4',
          type: 'select',
          target: { locators: ['role=combobox[name=Year]'] },
          value: '2026',
          capture: capture(),
        },
      ],
    })
    const result = validateRecording(recording)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.steps).toHaveLength(4)
    // Runtime mirror of the type-level assertion above: the draft/interpreter
    // can take the steps as they are.
    const replayable: WorkflowStep[] = result.doc.steps
    expect(replayable[0]?.type).toBe('navigate')
  })

  test('an empty steps array is valid: a recording where nothing was captured', () => {
    const result = validateRecording(baseRecording())
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.steps).toHaveLength(0)
  })

  test('steps without expect validate: recordings defer expect synthesis to draft creation', () => {
    const result = validateRecording(
      baseRecording({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', capture: capture() },
          { id: 's2', type: 'extract', target: { locators: ['css=#total'] }, capture: capture() },
        ],
      }),
    )
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })
})

describe('named structural errors', () => {
  test('unknown step types are rejected with STEP_TYPE_UNKNOWN', () => {
    const errors = expectRecordingReject(
      baseRecording({ steps: [{ id: 'x', type: 'upload', capture: capture() }] }),
    )
    expect(errors[0]?.code).toBe('STEP_TYPE_UNKNOWN')
    expect(errors[0]?.message).toContain('upload')
  })

  test('a step without capture metadata is a structural error', () => {
    const errors = expectRecordingReject(
      baseRecording({ steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/' }] }),
    )
    expect(errors[0]?.path).toBe('steps[0].capture')
    expect(errors[0]?.code).toMatch(/^ZOD_/)
  })
})

describe('money-write lock (task 3.3)', () => {
  const payStep = (effect: unknown) => ({
    id: 'pay',
    type: 'click',
    target: { locators: ['role=button[name=Pay now]'] },
    capture: capture({ dataSent: true, moneyLocked: true, effect }),
  })

  test('moneyLocked with effect read is rejected with MONEY_WRITE_LOCKED', () => {
    const errors = expectRecordingReject(baseRecording({ steps: [payStep('read')] }))
    const issue = errors.find((entry) => entry.code === 'MONEY_WRITE_LOCKED')
    expect(issue?.stepId).toBe('pay')
    expect(issue?.path).toBe('steps[0].capture.effect')
    expect(issue?.message).toMatch(/locked/)
  })

  test('moneyLocked with effect write validates', () => {
    const result = validateRecording(baseRecording({ steps: [payStep('write')] }))
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })
})

describe('capture locators', () => {
  const clickWithCapture = (locators: unknown[]) => ({
    id: 's1',
    type: 'click',
    target: { locators: ['role=button[name=Go]'] },
    capture: capture({ locators }),
  })

  test('LOCATOR_UNKNOWN for a capture locator outside the locator contract', () => {
    const errors = expectRecordingReject(
      baseRecording({ steps: [clickWithCapture([{ locator: 'xpath=//button', matches: 1 }])] }),
    )
    const issue = errors.find((entry) => entry.code === 'LOCATOR_UNKNOWN')
    expect(issue?.path).toBe('steps[0].capture.locators[0].locator')
    expect(issue?.stepId).toBe('s1')
  })

  test('LOCATOR_ORDER when capture candidates are stored out of ranked order', () => {
    const errors = expectRecordingReject(
      baseRecording({
        steps: [
          clickWithCapture([
            { locator: 'css=#go', matches: 1 },
            { locator: 'role=button[name=Go]', matches: 3 },
          ]),
        ],
      }),
    )
    const issue = errors.find((entry) => entry.code === 'LOCATOR_ORDER')
    expect(issue?.path).toBe('steps[0].capture.locators[1].locator')
  })

  test('non-decreasing ranks validate, duplicates of one rank included', () => {
    const result = validateRecording(
      baseRecording({
        steps: [
          clickWithCapture([
            { locator: 'role=button[name=Go]', matches: 1 },
            { locator: 'label=Go', matches: 1, within: 'css=#row' },
            { locator: 'css=#go', matches: 0 },
          ]),
        ],
      }),
    )
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })

  test('the shared target.locators pass still applies to recorded steps', () => {
    const errors = expectRecordingReject(
      baseRecording({
        steps: [
          {
            id: 's1',
            type: 'click',
            target: { locators: ['css=#go', 'role=button[name=Go]'] },
            capture: capture(),
          },
        ],
      }),
    )
    const issue = errors.find((entry) => entry.code === 'LOCATOR_ORDER')
    expect(issue?.path).toBe('steps[0].target.locators[1]')
  })
})

describe('shared semantic passes', () => {
  test('DUPLICATE_STEP_ID', () => {
    expect(
      codesOf(
        baseRecording({
          steps: [
            { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/one', capture: capture() },
            { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/two', capture: capture() },
          ],
        }),
      ),
    ).toContain('DUPLICATE_STEP_ID')
  })

  test('INPUT_NAME_INVALID for input names a placeholder could not reference', () => {
    expect(codesOf(baseRecording({ inputs: { 'two words': { type: 'text' } } }))).toContain(
      'INPUT_NAME_INVALID',
    )
  })

  test('semantic passes never run when the structure fails', () => {
    const errors = expectRecordingReject(baseRecording({ steps: [{ id: 's1', type: 'upload', capture: capture() }] }))
    expect(
      errors.every((issue) => issue.code.startsWith('ZOD_') || issue.code === 'STEP_TYPE_UNKNOWN'),
    ).toBe(true)
  })
})
