/**
 * Draft-creation tests (task 4.3; spec scenarios "Draft created from a
 * recording", "Month marked as an input", "Pay button in a recording",
 * "Portal signed the user out before recording"). Pure Node: the mapping
 * store is a stub lookup, validation is the real `validateWorkflow`.
 */

import { describe, expect, test } from 'vitest'
import type { CaptureMeta, RecordingDocument, RecordingStep } from '@bwa/workflow-schema'
import { createDraftFromRecording, draftBlockers, prefillItemStepId, synthesizeExpect, type DraftMappingRecord } from './draft'

/* ------------------------------------------------------------------ */
/* Fixtures — a realistic statements-portal recording                  */
/* ------------------------------------------------------------------ */

const PAGE_URL = 'https://portal.supplier.example/statements'

function capture(overrides: Partial<CaptureMeta> = {}): CaptureMeta {
  return {
    url: PAGE_URL,
    title: 'Statements',
    locators: [{ locator: 'css=body', matches: 1 }],
    dataSent: false,
    ...overrides,
  }
}

function step(overrides: Partial<RecordingStep> & { id: string; type: RecordingStep['type'] }): RecordingStep {
  const { id, type, ...rest } = overrides
  const base = { id, type, capture: capture(), ...rest } as unknown as RecordingStep
  return base
}

/** The 4-step recording: navigate, click, marked month type, constant select. */
function statementsRecording(overrides: Partial<RecordingDocument> = {}): RecordingDocument {
  return {
    kind: 'recording',
    schema: '1.0',
    id: 'rec_1',
    workflowId: 'wf_portal',
    name: 'Monthly statement',
    capturedAt: '2026-03-01T10:00:00.000Z',
    domains: ['portal.supplier.example'],
    inputs: { month_1: { type: 'month' } },
    steps: [
      step({ id: 'open', type: 'navigate', url: PAGE_URL }),
      step({
        id: 'search',
        type: 'click',
        target: { locators: ['role=button[name=Search]', 'css=#search-button'] },
        capture: capture({
          locators: [
            { locator: 'role=button[name=Search]', matches: 1 },
            { locator: 'css=#search-button', matches: 1 },
            { locator: 'text=Search', matches: 3 },
          ],
          a11y: { role: 'button', name: 'Search' },
        }),
      }),
      step({
        id: 'type-month',
        type: 'type',
        target: { locators: ['label=Month', 'css=#month-filter'] },
        value: '{{month_1}}',
        capture: capture({
          locators: [
            { locator: 'label=Month', matches: 2 },
            { locator: 'css=#month-filter', matches: 1 },
          ],
          valueInput: 'month_1',
        }),
      }),
      step({
        id: 'pick-month',
        type: 'select',
        target: { locators: ['css=#month-filter'] },
        value: '{{v2}}',
        capture: capture({
          locators: [{ locator: 'css=#month-filter', matches: 1 }],
          valueInput: undefined,
        }),
      }),
    ],
    ...overrides,
  }
}

function mapping(entries: DraftMappingRecord = {}): (workflowId: string) => Promise<DraftMappingRecord> {
  return async () => entries
}

const DEFAULT_MAPPING: DraftMappingRecord = {
  month_1: { value: '2026-02', type: 'month' },
  v2: { value: '2026-03', type: 'month' },
}

/* ------------------------------------------------------------------ */
/* The happy path (spec: Draft created from a recording)               */
/* ------------------------------------------------------------------ */

describe('createDraftFromRecording — the realistic 4-step recording', () => {
  test('produces a document that passes validateWorkflow, values inlined/kept correctly', async () => {
    const result = await createDraftFromRecording(statementsRecording(), mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    const doc = result.doc

    // Document envelope: id = the recording's workflow lineage, v1 draft, fetch, read-only.
    expect(doc).toMatchObject({
      id: 'wf_portal',
      schema: '1.0',
      version: 1,
      name: 'Monthly statement',
      kind: 'fetch',
    })
    expect(doc.permissions).toEqual({ domains: ['portal.supplier.example'], writes: false })

    // Steps: capture stripped, in order.
    expect(doc.steps.map((s) => s.id)).toEqual(['open', 'search', 'type-month', 'pick-month'])
    expect(doc.steps.every((s) => !('capture' in s))).toBe(true)

    // navigate: honest expect from the captured title.
    expect(doc.steps[0]).toMatchObject({ type: 'navigate', url: PAGE_URL, expect: { textVisible: 'Statements' } })

    // click: elementPresent from the CSS candidate whose matches === 1.
    expect(doc.steps[1]).toMatchObject({
      type: 'click',
      effect: 'read',
      expect: { elementPresent: 'css=#search-button' },
    })

    // marked month input: the whole {{month_1}} placeholder STAYS (declared input).
    expect(doc.steps[2]).toMatchObject({
      type: 'type',
      effect: 'read',
      value: '{{month_1}}',
      expect: { fieldEquals: '{{month_1}}' },
    })

    // unmarked masked value: inlined from the mapping (the raw captured value).
    expect(doc.steps[3]).toMatchObject({
      type: 'select',
      effect: 'read',
      value: '2026-03',
      expect: { fieldEquals: '2026-03' },
    })
  })

  test('declared inputs gain the captured value as default; the month input keeps type month', async () => {
    const result = await createDraftFromRecording(statementsRecording(), mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    expect(result.doc.inputs).toEqual({ month_1: { type: 'month', default: '2026-02' } })
  })

  test('a marked input WITHOUT a mapping entry keeps no default (but stays a placeholder)', async () => {
    const result = await createDraftFromRecording(statementsRecording(), mapping({ v2: { value: '2026-03', type: 'month' } }))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    expect(result.doc.inputs).toEqual({ month_1: { type: 'month' } })
    expect(result.doc.steps[2]).toMatchObject({ value: '{{month_1}}' })
  })

  test('steps with no captured value synthesize a presence expectation instead of fieldEquals', async () => {
    const recording = statementsRecording()
    const typeStep = recording.steps[2] as Extract<RecordingStep, { type: 'type' }>
    recording.steps[2] = { ...typeStep, value: undefined }
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    expect(result.doc.steps[2]).toMatchObject({ expect: { elementPresent: 'css=#month-filter' } })
  })
})

/* ------------------------------------------------------------------ */
/* Expect synthesis (elementPresent format verified vs the interpreter) */
/* ------------------------------------------------------------------ */

describe('synthesizeExpect', () => {
  test('navigate without a captured title falls back to the honest css=body presence check', () => {
    const navigate = step({ id: 'open', type: 'navigate', url: PAGE_URL, capture: capture({ title: undefined }) })
    expect(synthesizeExpect(navigate)).toEqual({ elementPresent: 'css=body' })
  })

  test('click prefers the unique CSS candidate; falls back to the first CSS candidate', () => {
    const unique = step({
      id: 'a',
      type: 'click',
      target: { locators: ['css=#ok'] },
      capture: capture({
        locators: [
          { locator: 'css=.row > button', matches: 4 },
          { locator: 'css=#ok', matches: 1 },
        ],
      }),
    })
    expect(synthesizeExpect(unique)).toEqual({ elementPresent: 'css=#ok' })

    const fallback = step({
      id: 'b',
      type: 'click',
      target: { locators: ['css=.drifted'] },
      capture: capture({
        locators: [
          { locator: 'role=button[name=Go]', matches: 1 },
          { locator: 'css=.drifted', matches: 0 },
          { locator: 'css=.other', matches: 2 },
        ],
      }),
    })
    expect(synthesizeExpect(fallback)).toEqual({ elementPresent: 'css=.drifted' })
  })

  test('a click without any CSS candidate uses the best-matching captured candidate (same resolver)', () => {
    const click = step({
      id: 'c',
      type: 'click',
      target: { locators: ['role=button[name=Go]'] },
      capture: capture({
        locators: [
          { locator: 'role=button[name=Go]', matches: 1 },
          { locator: 'text=Go', matches: 2 },
        ],
      }),
    })
    expect(synthesizeExpect(click)).toEqual({ elementPresent: 'role=button[name=Go]' })
  })
})

/* ------------------------------------------------------------------ */
/* Money / write refusals (spec: Pay button in a recording)            */
/* ------------------------------------------------------------------ */

describe('createDraftFromRecording — version-1 refusals', () => {
  test('a money-locked "Pay now" step refuses the draft and says version 1 cannot include it', async () => {
    const recording = statementsRecording()
    recording.steps.push(
      step({
        id: 'pay',
        type: 'click',
        target: { locators: ['role=button[name=Pay now]'] },
        capture: capture({
          effect: 'write',
          moneyLocked: true,
          a11y: { role: 'button', name: 'Pay now' },
        }),
      }),
    )
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toHaveLength(1)
    expect(result.errors[0]).toContain('"pay"')
    expect(result.errors[0]).toContain('Pay now')
    expect(result.errors[0]).toContain('version 1')
    // The pure preview agrees word-for-word.
    expect(draftBlockers(recording)).toEqual(result.errors)
  })

  test('a money word in the name holds the draft until the user says the step only shows results', async () => {
    const recording = statementsRecording()
    const search = (extra: Partial<CaptureMeta>): RecordingStep =>
      step({ id: 'search', type: 'click', target: { locators: ['css=#search-button'] }, capture: capture({ dataSent: false, a11y: { role: 'button', name: 'Payment history' }, ...extra }) })
    recording.steps[1] = search({})
    const held = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(held.ok).toBe(false)
    if (held.ok) return
    expect(held.errors).toHaveLength(1)
    expect(held.errors[0]).toContain('Payment history')
    expect(held.errors[0]).toContain('the effect question is unanswered')
    expect(held.errors[0]).not.toContain('send data')

    recording.steps[1] = search({ effectAnswer: 'show-only', effect: 'read' })
    const made = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(made.ok).toBe(true)
  })

  test('an old recording keeps its money lock, also where it would not be locked today', () => {
    const recording = statementsRecording()
    recording.steps[1] = step({ id: 'search', type: 'click', target: { locators: ['css=#search-button'] }, capture: capture({ effect: 'write', moneyLocked: true, a11y: { role: 'link', name: 'Payment history' } }) })
    expect(draftBlockers(recording)).toHaveLength(1)
    expect(draftBlockers(recording)[0]).toContain('money-moving action')
  })

  test('a captured write effect refuses even without the money lock', async () => {
    const recording = statementsRecording()
    recording.steps[1] = step({
      id: 'search',
      type: 'click',
      target: { locators: ['css=#search-button'] },
      capture: capture({ effect: 'write' }),
    })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('"search"')
    expect(result.errors[0]).toContain('write')
  })

  test('a "changes" answer refuses — version 1 cannot repeat an action that changes anything', async () => {
    const recording = statementsRecording()
    recording.steps[3] = step({
      id: 'pick-month',
      type: 'select',
      target: { locators: ['css=#month-filter'] },
      value: '{{v2}}',
      capture: capture({ dataSent: true, effectAnswer: 'changes' }),
    })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('"pick-month"')
    expect(result.errors[0]).toContain('changes')
  })
})

/* ------------------------------------------------------------------ */
/* The unanswered effect question is a gate (fix tasks 3.1/3.3;        */
/* design decision 3 of fix-offline-and-recorder-review)               */
/* ------------------------------------------------------------------ */

describe('createDraftFromRecording — unanswered effect question blocks the draft', () => {
  test('a data-sent step with no answer blocks the draft and points back to the review screen', async () => {
    const recording = statementsRecording()
    recording.steps.push(
      step({
        id: 'export',
        type: 'click',
        target: { locators: ['role=button[name=Export]'] },
        capture: capture({ dataSent: true, a11y: { role: 'button', name: 'Export' } }),
      }),
    )
    // The pure preview names the step and sends the user back to the
    // question — it refuses through the SAME predicate the review screen
    // asks with (needsEffectAnswer).
    const blockers = draftBlockers(recording)
    expect(blockers).toHaveLength(1)
    expect(blockers[0]).toContain('"export"')
    expect(blockers[0]).toContain('unanswered')
    expect(blockers[0]).toContain('review screen')

    // The create attempt refuses with the very same words.
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors).toEqual(blockers)
  })

  test('the same step after a "show-only" answer passes — the gate is the question, answered', async () => {
    const recording = statementsRecording()
    recording.steps.push(
      step({
        id: 'export',
        type: 'click',
        target: { locators: ['role=button[name=Export]'] },
        capture: capture({ dataSent: true, effectAnswer: 'show-only' }),
      }),
    )
    expect(draftBlockers(recording)).toEqual([])
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    // The answered step survives as an honest read step.
    expect(result.doc.steps.at(-1)).toMatchObject({ id: 'export', type: 'click', effect: 'read' })
  })
})

/* ------------------------------------------------------------------ */
/* Value inlining failures                                             */
/* ------------------------------------------------------------------ */

describe('createDraftFromRecording — value inlining failures', () => {
  test('an unmarked placeholder with no captured value refuses (never a broken draft)', async () => {
    const result = await createDraftFromRecording(statementsRecording(), mapping({ month_1: { value: '2026-02', type: 'month' } }))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('{{v2}}')
  })

  test('an inlined value that still contains {{ refuses — it would break placeholder validation', async () => {
    const result = await createDraftFromRecording(
      statementsRecording(),
      mapping({ month_1: { value: '2026-02', type: 'month' }, v2: { value: 'Total {{month_1}} due', type: 'text' } }),
    )
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('"pick-month"')
    expect(result.errors[0]).toContain('{{')
  })
})

/* ------------------------------------------------------------------ */
/* Sign-in preamble (spec: Portal signed the user out before recording)*/
/* ------------------------------------------------------------------ */

describe('createDraftFromRecording — sign-in preamble (task 2.10)', () => {
  test('signInSuspended prepends the post-sign-in check with onFail request_sign_in', async () => {
    const recording = statementsRecording({
      signInSuspended: true,
      postSignInUrl: PAGE_URL,
      postSignInTitle: 'Statements',
    })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    expect(result.doc.steps).toHaveLength(5)
    expect(result.doc.steps[0]).toEqual({
      id: 'sign-in-check',
      type: 'navigate',
      url: PAGE_URL,
      expect: { textVisible: 'Statements' },
      onFail: 'request_sign_in',
    })
  })

  test('a missing postSignInTitle degrades to the honest css=body presence check', async () => {
    const recording = statementsRecording({ signInSuspended: true, postSignInUrl: PAGE_URL })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    expect(result.doc.steps[0]).toMatchObject({ expect: { elementPresent: 'css=body' }, onFail: 'request_sign_in' })
  })

  test('a suspended sign-in with NO postSignInUrl refuses honestly', async () => {
    const recording = statementsRecording({ signInSuspended: true })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('post-sign-in URL')
  })

  test('a captured step already named sign-in-check refuses (the preamble id would collide)', async () => {
    const recording = statementsRecording({
      signInSuspended: true,
      postSignInUrl: PAGE_URL,
      postSignInTitle: 'Statements',
    })
    recording.steps[0] = step({ id: 'sign-in-check', type: 'navigate', url: PAGE_URL })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('sign-in-check')
  })
})

/* ------------------------------------------------------------------ */
/* Empty recordings                                                    */
/* ------------------------------------------------------------------ */

describe('createDraftFromRecording — empty recording', () => {
  test('a recording with no steps refuses before validation', async () => {
    const recording = statementsRecording({ steps: [] })
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.errors[0]).toContain('captured no steps')
  })
})

/* ------------------------------------------------------------------ */
/* Item-step pre-fill (add-readiness-check task 4.3)                    */
/* ------------------------------------------------------------------ */

describe('prefillItemStepId — cases.item pre-fill', () => {
  test('the LAST download step wins (the item itself, after intermediate files)', () => {
    const steps = [
      { id: 'open', type: 'navigate', url: PAGE_URL },
      { id: 'list-pdf', type: 'download', target: { locators: ['css=#list'] }, saveAs: 'list.pdf' },
      { id: 'get-statement', type: 'download', target: { locators: ['css=#statement'] }, saveAs: 'statement.pdf' },
      { id: 'done', type: 'click', target: { locators: ['css=#ok'] } },
    ] as unknown as import('@bwa/workflow-schema').WorkflowStep[]
    expect(prefillItemStepId(steps)).toBe('get-statement')
  })

  test('no download step → undefined (cases stays unset)', () => {
    const steps = [
      { id: 'open', type: 'navigate', url: PAGE_URL },
      { id: 'read', type: 'extract', target: { locators: ['css=#row'] }, set: 'row' },
    ] as unknown as import('@bwa/workflow-schema').WorkflowStep[]
    expect(prefillItemStepId(steps)).toBeUndefined()
  })

  test('a recording with a download step creates the draft with cases.item pre-filled', async () => {
    const recording = statementsRecording()
    recording.steps.push(
      step({
        id: 'get-statement',
        type: 'download',
        target: { locators: ['text=Download statement', 'css=#statement-link'] },
        saveAs: 'statement.pdf',
        capture: capture({
          locators: [
            { locator: 'text=Download statement', matches: 2 },
            { locator: 'css=#statement-link', matches: 1 },
          ],
        }),
      }),
    )
    const result = await createDraftFromRecording(recording, mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    // cases.item pre-fills; the two standing questions stay UNSET — the
    // readiness view asks them (nothingFound/several answered there).
    expect(result.doc.cases).toEqual({ item: 'get-statement' })
  })

  test('a recording with NO download step creates the draft without cases', async () => {
    const result = await createDraftFromRecording(statementsRecording(), mapping(DEFAULT_MAPPING))
    if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(' | ')}`)
    expect(result.doc.cases).toBeUndefined()
  })
})
