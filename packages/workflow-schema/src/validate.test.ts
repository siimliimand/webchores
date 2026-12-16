import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument } from './schema'
import { SCHEMA_VERSION } from './schema'
import { validateWorkflow, type ValidationIssue } from './validate'

const finalPlanDoc = JSON.parse(
  readFileSync(new URL('../tests/corpus/valid-final-plan.json', import.meta.url), 'utf8'),
) as WorkflowDocument

function baseDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'wf_test',
    schema: SCHEMA_VERSION,
    version: 1,
    name: 'Test workflow',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: { textVisible: 'Portal' } },
    ],
    ...overrides,
  }
}

function expectReject(doc: unknown): ValidationIssue[] {
  const result = validateWorkflow(doc)
  if (result.ok) throw new Error(`expected validation to fail: ${JSON.stringify(result.doc.steps)}`)
  return result.errors
}

function codesOf(doc: unknown): string[] {
  return expectReject(doc).map((issue) => issue.code)
}

describe('acceptance', () => {
  test('the canonical Final Plan example passes unchanged', () => {
    const result = validateWorkflow(finalPlanDoc)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.id).toBe('wf_portal_statement')
    expect(result.doc.steps).toHaveLength(6)
  })

  test('a subdomain of a declared domain is allowed', () => {
    const doc = baseDoc({
      permissions: { domains: ['supplier.example'], writes: false },
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://cdn.portal.supplier.example/a',
          expect: { textVisible: 'A' },
        },
      ],
    })
    const result = validateWorkflow(doc)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })

  test('a caption locator ranks with label text', () => {
    const doc = (locators: string[]) =>
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          { id: 's2', type: 'extract', target: { locators }, set: 'kind', expect: {} },
        ],
      })
    expect(codesOf(doc(['css=#x', 'beside=Töö tüüp']))).toContain('LOCATOR_ORDER')
    expect(validateWorkflow(doc(['beside=Töö tüüp', 'css=#x'])).ok).toBe(true)
    expect(validateWorkflow(doc(['label=A', 'beside=B', 'label=C'])).ok).toBe(true)
  })

  test('a caption locator with an empty caption is an unknown locator', () => {
    const doc = baseDoc({
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
        { id: 's2', type: 'extract', target: { locators: ['beside=  '] }, set: 'kind', expect: {} },
      ],
    })
    expect(codesOf(doc)).toContain('LOCATOR_UNKNOWN')
  })

  test('structural failures come back with generic ZOD_ codes', () => {
    const doc = baseDoc()
    delete doc.name
    expect(codesOf(doc)).toContain('ZOD_INVALID_TYPE')
  })

  test('issues point at the offending location', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          {
            id: 's2',
            type: 'click',
            effect: 'read',
            target: { locators: ['css=#go', 'role=button[name=Go]'] },
            expect: {},
          },
        ],
      }),
    )
    const order = errors.find((issue) => issue.code === 'LOCATOR_ORDER')
    expect(order?.path).toBe('steps[1].target.locators[1]')
    expect(order?.stepId).toBe('s2')
  })
})

describe('named structural errors', () => {
  test('SCHEMA_VERSION_UNSUPPORTED tells the user to update', () => {
    const errors = expectReject(baseDoc({ schema: '2.0' }))
    const issue = errors[0]
    expect(issue?.code).toBe('SCHEMA_VERSION_UNSUPPORTED')
    expect(issue?.path).toBe('schema')
    expect(issue?.message).toMatch(/update the extension/i)
  })

  test('WRITES_FORBIDDEN', () => {
    expect(codesOf(baseDoc({ permissions: { domains: ['portal.supplier.example'], writes: true } }))).toContain(
      'WRITES_FORBIDDEN',
    )
  })

  test('STEP_TYPE_UNKNOWN names the type, including later-phase types', () => {
    for (const type of ['upload', 'call_server', 'decide', 'script']) {
      const errors = expectReject(baseDoc({ steps: [{ id: 'x', type }] }))
      expect(errors[0]?.code).toBe('STEP_TYPE_UNKNOWN')
      expect(errors[0]?.message).toContain(type)
    }
  })
})

describe('buildMode (task 1.1, add-guided-builder)', () => {
  test('a guided session draft declaring buildMode guided validates', () => {
    const result = validateWorkflow(baseDoc({ buildMode: 'guided' }))
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.buildMode).toBe('guided')
  })

  test('buildMode "chat" fails validation naming the field (spec scenario)', () => {
    const errors = expectReject(baseDoc({ buildMode: 'chat' }))
    const issue = errors.find((entry) => entry.path === 'buildMode')
    expect(issue, 'an issue at path buildMode').toBeDefined()
    expect(issue?.message).toContain('buildMode')
    expect(issue?.message).toContain('guided')
  })

  test('an absent buildMode stays valid (documents authored before the field)', () => {
    const result = validateWorkflow(baseDoc())
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.buildMode).toBeUndefined()
  })
})

describe('named semantic errors', () => {
  test('COMPARE_INVALID when a fetch document contains a compare step, naming the step (add-watch-workflows)', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          { id: 's2', type: 'compare', source: 'rows' },
        ],
      }),
    )
    const issue = errors.find((entry) => entry.code === 'COMPARE_INVALID')
    expect(issue?.stepId).toBe('s2')
    expect(issue?.path).toBe('steps[1]')
    expect(issue?.message).toMatch(/only a watch workflow/)
  })

  test('DUPLICATE_STEP_ID', () => {
    expect(
      codesOf(
        baseDoc({
          steps: [
            { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/one', expect: {} },
            { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/two', expect: {} },
          ],
        }),
      ),
    ).toContain('DUPLICATE_STEP_ID')
  })

  test('EXPECT_MISSING on every page step that lacks expect, naming the step', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/' },
          { id: 's2', type: 'extract', target: { locators: ['css=#a'] } },
        ],
      }),
    )
    const missing = errors.filter((entry) => entry.code === 'EXPECT_MISSING')
    expect(missing).toHaveLength(2)
    expect(missing.map((entry) => entry.stepId)).toEqual(['s1', 's2'])
  })

  test('EFFECT_MISSING on an acting step, naming the step', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          { id: 's2', type: 'click', target: { locators: ['role=button[name=Go]'] }, expect: {} },
        ],
      }),
    )
    const issue = errors.find((entry) => entry.code === 'EFFECT_MISSING')
    expect(issue?.stepId).toBe('s2')
  })

  test('EFFECT_WRITE refuses write steps even when permissions.writes is false', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          {
            id: 's2',
            type: 'select',
            effect: 'write',
            target: { locators: ['role=combobox[name=Month]'] },
            value: 'January',
            expect: { fieldEquals: 'January' },
          },
        ],
      }),
    )
    const issue = errors.find((entry) => entry.code === 'EFFECT_WRITE')
    expect(issue?.stepId).toBe('s2')
    expect(issue?.message).toMatch(/refuses write steps/)
  })

  test('LOCATOR_ORDER rejects a structural locator before a semantic one', () => {
    expect(
      codesOf(
        baseDoc({
          steps: [
            { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
            {
              id: 's2',
              type: 'click',
              effect: 'read',
              target: { locators: ['pos=10,20', 'label=Go'] },
              expect: {},
            },
          ],
        }),
      ),
    ).toContain('LOCATOR_ORDER')
  })

  test('LOCATOR_ORDER allows duplicates of one rank', () => {
    const doc = baseDoc({
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
        {
          id: 's2',
          type: 'click',
          effect: 'read',
          target: { locators: ['label=Go', 'label=Go again', 'css=#go'] },
          expect: {},
        },
      ],
    })
    const result = validateWorkflow(doc)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })

  test('LOCATOR_UNKNOWN rejects locator classes outside the contract', () => {
    expect(
      codesOf(
        baseDoc({
          steps: [
            { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
            {
              id: 's2',
              type: 'click',
              effect: 'read',
              target: { locators: ['xpath=//button'] },
              expect: {},
            },
          ],
        }),
      ),
    ).toContain('LOCATOR_UNKNOWN')
  })

  test('LOOP_CAP_MISSING when a loop has no maxIterations', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          { id: 's2', type: 'loop', steps: ['s1'] },
        ],
      }),
    )
    expect(errors.map((issue) => issue.code)).toContain('LOOP_CAP_MISSING')
  })

  test('STEP_REF_UNKNOWN for branch and loop references', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          { id: 's2', type: 'branch', left: 'a', op: '==', right: 'b', thenStep: 'nope', elseStep: 'nada' },
          { id: 's3', type: 'loop', maxIterations: 5, steps: ['ghost'] },
        ],
      }),
    )
    const refs = errors.filter((issue) => issue.code === 'STEP_REF_UNKNOWN')
    expect(refs).toHaveLength(3)
  })

  test('DOMAIN_MISMATCH for hosts outside the declared domains', () => {
    expect(
      codesOf(baseDoc({ steps: [{ id: 's1', type: 'navigate', url: 'https://elsewhere.example/page', expect: {} }] })),
    ).toContain('DOMAIN_MISMATCH')
    // A placeholder-only host cannot be confirmed to be inside the sites.
    expect(
      codesOf(baseDoc({ steps: [{ id: 's1', type: 'navigate', url: 'https://{{host}}/page', expect: {} }] })),
    ).toContain('DOMAIN_MISMATCH')
  })

  test('PLACEHOLDER_UNKNOWN across idempotencyKey and step urls', () => {
    const errors = expectReject(
      baseDoc({
        inputs: { month: { type: 'month', default: 'previous_month' } },
        idempotencyKey: 'statement:{{month}}:{{bogus}}',
        steps: [{ id: 's1', type: 'navigate', url: 'https://portal.supplier.example/{{bogus}}', expect: {} }],
      }),
    )
    const paths = errors.filter((issue) => issue.code === 'PLACEHOLDER_UNKNOWN').map((issue) => issue.path)
    expect(paths).toContain('idempotencyKey')
    expect(paths).toContain('steps[0].url')
  })

  test('PLACEHOLDER_UNKNOWN accepts declared inputs and earlier transform variables, rejects later ones', () => {
    const transform = {
      id: 's1',
      type: 'transform',
      set: 'label',
      fn: 'format_date',
      args: { value: '{{month}}', pattern: 'MM.YYYY' },
    }
    const select = {
      id: 's2',
      type: 'select',
      effect: 'read',
      target: { locators: ['role=combobox[name=Month]'] },
      value: '{{label}}',
      expect: { fieldEquals: '{{label}}' },
    }
    const okDoc = baseDoc({ inputs: { month: { type: 'month', default: 'previous_month' } }, steps: [transform, select] })
    const result = validateWorkflow(okDoc)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))

    // The same variable used BEFORE its transform is unknown.
    expect(codesOf(baseDoc({ inputs: { month: { type: 'month', default: 'previous_month' } }, steps: [select, transform] }))).toContain(
      'PLACEHOLDER_UNKNOWN',
    )
  })

  test('LATE_WINDOW_CONFLICT when both late windows are declared', () => {
    const errors = expectReject(
      baseDoc({
        trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'Europe/Berlin', lateRunDays: 5, lateRunHours: 6 },
      }),
    )
    expect(errors.map((issue) => issue.code)).toContain('LATE_WINDOW_CONFLICT')
    // The plain-words default follows design decision 7 of
    // add-offline-aware-scheduling (no longer the flat 2-day window).
    const message = errors.find((issue) => issue.code === 'LATE_WINDOW_CONFLICT')?.message ?? ''
    expect(message).toContain('until the next occurrence, at most 7 days')
    expect(message).not.toContain('2-day')
  })

  test('INPUT_DEFAULT_INVALID when previous_month is used for a non-month input', () => {
    expect(codesOf(baseDoc({ inputs: { day: { type: 'date', default: 'previous_month' } } }))).toContain(
      'INPUT_DEFAULT_INVALID',
    )
  })

  test('INPUT_NAME_INVALID for input names a placeholder could not reference', () => {
    expect(codesOf(baseDoc({ inputs: { 'two words': { type: 'text' } } }))).toContain('INPUT_NAME_INVALID')
  })

  test('within.containsText is a placeholder surface (design decision 3, harden-run-correctness)', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          {
            id: 's2',
            type: 'click',
            effect: 'read',
            target: {
              locators: ['role=link[name=Download]'],
              within: { role: 'row', containsText: '{{quarterLabel}}' },
            },
            expect: {},
          },
        ],
      }),
    )
    const issue = errors.find((entry) => entry.code === 'PLACEHOLDER_UNKNOWN')
    expect(issue?.path).toBe('steps[1].target.within.containsText')
    expect(issue?.stepId).toBe('s2')
    expect(issue?.message).toContain('{{quarterLabel}}')

    // A placeholder that resolves — through an earlier transform variable — passes.
    const result = validateWorkflow(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          {
            id: 's2',
            type: 'transform',
            set: 'rowLabel',
            fn: 'format_date',
            args: { value: '2026-10-01', pattern: 'MM.YYYY' },
          },
          {
            id: 's3',
            type: 'click',
            effect: 'read',
            target: {
              locators: ['role=link[name=Download]'],
              within: { role: 'row', containsText: '{{rowLabel}}' },
            },
            expect: {},
          },
        ],
      }),
    )
    expect(result.ok).toBe(true)
  })

  test('semantic passes never run when the structure fails', () => {
    const errors = expectReject(baseDoc({ steps: [{ id: 's1', type: 'upload' }] }))
    expect(
      errors.every((issue) => issue.code.startsWith('ZOD_') || issue.code === 'STEP_TYPE_UNKNOWN'),
    ).toBe(true)
  })
})

describe('idempotency key rule (design decision 4, harden-run-correctness)', () => {
  test('a key built from a time-relative input is accepted: statement:{{month}}', () => {
    const result = validateWorkflow(
      baseDoc({
        inputs: { month: { type: 'month', default: 'previous_month' } },
        idempotencyKey: 'statement:{{month}}',
      }),
    )
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.idempotencyKey).toBe('statement:{{month}}')
  })

  test('a key whose placeholders name only fixed inputs is rejected, naming the key: report:{{account}}', () => {
    const errors = expectReject(
      baseDoc({
        inputs: { account: { type: 'text', default: '4711' } },
        idempotencyKey: 'report:{{account}}',
      }),
    )
    const issue = errors.find((entry) => entry.code === 'IDEMPOTENCY_KEY_NOT_TIME_RELATIVE')
    expect(issue).toBeDefined()
    expect(issue?.path).toBe('idempotencyKey')
    expect(issue?.message).toContain('report:{{account}}')
    expect(issue?.message).toMatch(/time-relative/)
  })

  test('a key with no placeholders at all is rejected', () => {
    const errors = expectReject(baseDoc({ idempotencyKey: 'statement:fixed-everywhere' }))
    expect(errors.map((issue) => issue.code)).toContain('IDEMPOTENCY_KEY_NOT_TIME_RELATIVE')
  })

  test('a key naming only a transform variable is rejected (keys resolve from inputs, before any step runs)', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
          { id: 's2', type: 'transform', set: 'label', fn: 'format_date', args: { value: '2026-10-01', pattern: 'MM.YYYY' } },
        ],
        idempotencyKey: 'statement:{{label}}',
      }),
    )
    expect(errors.map((issue) => issue.code)).toContain('IDEMPOTENCY_KEY_NOT_TIME_RELATIVE')
  })

  test('one time-relative placeholder among fixed ones is enough', () => {
    const result = validateWorkflow(
      baseDoc({
        inputs: {
          account: { type: 'text', default: '4711' },
          month: { type: 'month', default: 'previous_month' },
        },
        idempotencyKey: 'statement:{{account}}:{{month}}',
      }),
    )
    expect(result.ok).toBe(true)
  })

  test('no key at all stays valid — fetching the current report needs none', () => {
    expect(validateWorkflow(baseDoc()).ok).toBe(true)
  })
})

describe('watch workflows (add-watch-workflows tasks 1.1 and 1.2)', () => {
  /** A table extract (container scope = the list/table marker) filling `rows`. */
  const tableExtract = {
    id: 's2',
    type: 'extract',
    set: 'rows',
    target: {
      locators: ['css=tbody tr'],
      within: { role: 'table', containsText: 'Inbox' },
    },
    expect: { elementPresent: 'css=tbody tr' },
  }
  const listExtract = {
    id: 's2',
    type: 'extract',
    set: 'rows',
    target: {
      locators: ['css=li'],
      within: { role: 'list', containsText: 'Announcements' },
    },
    expect: { elementPresent: 'css=li' },
  }
  const nav = { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/inbox', expect: { textVisible: 'Inbox' } }
  const output = { id: 's4', type: 'output', kind: 'email_notice', to: 'owner' }
  const compare = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 's3',
    type: 'compare',
    source: 'rows',
    ...overrides,
  })

  function watchDoc(overrides: Record<string, unknown> = {}, steps: unknown[] = [nav, tableExtract, compare(), output]): Record<string, unknown> {
    return baseDoc({
      kind: 'watch',
      trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'Europe/Berlin' },
      ...overrides,
      steps,
    })
  }

  test('a valid watch with a table extract, a compare and no idempotency key validates', () => {
    const result = validateWorkflow(watchDoc())
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.kind).toBe('watch')
  })

  test('a watch document without a compare step fails, naming the rule', () => {
    const errors = expectReject(watchDoc({}, [nav, tableExtract, output]))
    const issue = errors.find((entry) => entry.code === 'COMPARE_INVALID')
    expect(issue?.path).toBe('steps')
    expect(issue?.message).toMatch(/exactly one compare step/)
  })

  test('a watch document with two compare steps fails, naming each extra step', () => {
    const steps = [nav, tableExtract, compare(), compare({ id: 's5' }), output]
    const errors = expectReject(watchDoc({}, steps))
    const issues = errors.filter((entry) => entry.code === 'COMPARE_INVALID')
    expect(issues).toHaveLength(1)
    expect(issues[0]?.stepId).toBe('s5')
    expect(issues[0]?.message).toMatch(/second compare step/)
  })

  test('compare reading a LATER extract fails, naming the compare step', () => {
    const steps = [nav, compare(), tableExtract, output]
    const errors = expectReject(watchDoc({}, steps))
    const issue = errors.find((entry) => entry.code === 'COMPARE_INVALID')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.path).toBe('steps[1].source')
    expect(issue?.message).toContain('"rows"')
    expect(issue?.message).toMatch(/no earlier extract step fills/)
  })

  test('compare naming an unknown variable fails, naming the compare step', () => {
    const steps = [nav, tableExtract, compare({ source: 'ghost' }), output]
    const errors = expectReject(watchDoc({}, steps))
    const issue = errors.find((entry) => entry.code === 'COMPARE_INVALID')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toContain('"ghost"')
    expect(issue?.message).toMatch(/no earlier extract step fills/)
  })

  test('compare reading a single-value extract (no container scope) fails', () => {
    const singleValue = {
      id: 's2',
      type: 'extract',
      set: 'rows',
      target: { locators: ['css=#total'] },
      expect: {},
    }
    const steps = [nav, singleValue, compare(), output]
    const errors = expectReject(watchDoc({}, steps))
    const issue = errors.find((entry) => entry.code === 'COMPARE_INVALID')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toMatch(/single value/)
    expect(issue?.message).toMatch(/target\.within/)
  })

  test('key fields are valid for a table source and rejected for a list source', () => {
    const tableResult = validateWorkflow(watchDoc({}, [nav, tableExtract, compare({ key: ['orderNumber'] }), output]))
    if (!tableResult.ok) throw new Error(JSON.stringify(tableResult.errors))

    const errors = expectReject(watchDoc({}, [nav, listExtract, compare({ key: ['orderNumber'] }), output]))
    const issue = errors.find((entry) => entry.code === 'COMPARE_INVALID')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.path).toBe('steps[2].key')
    expect(issue?.message).toMatch(/list/)
  })

  test('a watch document must not declare an idempotencyKey (design decision 6)', () => {
    const errors = expectReject(watchDoc({ idempotencyKey: 'check:{{month}}', inputs: { month: { type: 'month', default: 'previous_month' } } }))
    const issue = errors.find((entry) => entry.code === 'IDEMPOTENCY_KEY_FORBIDDEN')
    expect(issue).toBeDefined()
    expect(issue?.path).toBe('idempotencyKey')
    expect(issue?.message).toMatch(/seen-items store/)
    // The Fetch-only time-relative rule must not pile on: Watch has its own rule.
    expect(errors.map((entry) => entry.code)).not.toContain('IDEMPOTENCY_KEY_NOT_TIME_RELATIVE')
  })

  test('a watch document must not declare catchUp each, naming the trigger', () => {
    const errors = expectReject(
      watchDoc({ trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'Europe/Berlin', catchUp: 'each' } }),
    )
    const issue = errors.find((entry) => entry.code === 'CATCH_UP_FORBIDDEN')
    expect(issue).toBeDefined()
    expect(issue?.path).toBe('trigger.catchUp')
    expect(issue?.message).toMatch(/catches up latest/)
  })

  test('a watch document whose time-relative input derives each fails too', () => {
    const errors = expectReject(
      watchDoc({ inputs: { month: { type: 'month', default: 'previous_month' } } }),
    )
    const issue = errors.find((entry) => entry.code === 'CATCH_UP_FORBIDDEN')
    expect(issue).toBeDefined()
    expect(issue?.path).toBe('inputs.month')
    expect(issue?.message).toMatch(/derives the catch-up policy "each"/)
  })

  test('a valid watch may declare catchUp latest and allowEmpty', () => {
    const result = validateWorkflow(
      watchDoc(
        { trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'Europe/Berlin', catchUp: 'latest' } },
        [nav, tableExtract, compare({ allowEmpty: true, report: 'new_and_removed' }), output],
      ),
    )
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })

  test('includeChanges is an email_notice-only choice (design decision 7)', () => {
    const result = validateWorkflow(watchDoc({}, [nav, tableExtract, compare(), { ...output, includeChanges: true }]))
    if (!result.ok) throw new Error(JSON.stringify(result.errors))

    const errors = expectReject(
      watchDoc({}, [nav, tableExtract, compare(), { id: 's4', type: 'output', kind: 'local_file', path: 'Out/x.txt', includeChanges: true }]),
    )
    const issue = errors.find((entry) => entry.code === 'INCLUDE_CHANGES_INVALID')
    expect(issue).toBeDefined()
    expect(issue?.stepId).toBe('s4')
    expect(issue?.path).toBe('steps[3].includeChanges')
    expect(issue?.message).toMatch(/only an email_notice output/)
  })

  test('existing fetch documents validate exactly as before', () => {
    expect(validateWorkflow(baseDoc()).ok).toBe(true)
    expect(validateWorkflow(finalPlanDoc).ok).toBe(true)
  })
})

describe('save_page kinds (task 7.7)', () => {
  const nav = { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} }

  test('html, text and the absent (default) kind all validate', () => {
    const step = (kind: unknown) => ({
      id: 's2',
      type: 'save_page',
      ...(kind !== undefined ? { kind } : {}),
      saveAs: 'Archive/page.html',
      expect: {},
    })
    expect(validateWorkflow(baseDoc({ steps: [nav, step('html')] })).ok).toBe(true)
    expect(validateWorkflow(baseDoc({ steps: [nav, step('text')] })).ok).toBe(true)
    expect(validateWorkflow(baseDoc({ steps: [nav, step(undefined)] })).ok).toBe(true)
  })

  test('a kind outside the vocabulary is a structural error naming the type constraint', () => {
    const errors = expectReject(
      baseDoc({
        steps: [
          nav,
          { id: 's2', type: 'save_page', kind: 'pdf', saveAs: 'Archive/page.pdf', expect: {} },
        ],
      }),
    )
    expect(errors.map((issue) => issue.code)).toContain('ZOD_INVALID_VALUE')
  })
})

describe('email attachments (add-email-file-attachments task 1.1)', () => {
  const nav = { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} }
  const download = {
    id: 's2',
    type: 'download',
    effect: 'read',
    target: { locators: ['role=link[name=Download PDF]'] },
    saveAs: 'Statements/statement.pdf',
    expect: {},
  }
  const output = (overrides: Record<string, unknown> = {}) => ({
    id: 's3',
    type: 'output',
    kind: 'email_notice',
    to: 'owner',
    subject: 'Statement attached',
    ...overrides,
  })

  test('accepts an email_notice attaching an earlier download', () => {
    const result = validateWorkflow(baseDoc({ steps: [nav, download, output({ attach: 's2' })] }))
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.steps).toHaveLength(3)
  })

  test('ATTACH_INVALID when the attachment names a later step', () => {
    const errors = expectReject(baseDoc({ steps: [nav, output({ attach: 's2' }), download] }))
    const issue = errors.find((entry) => entry.code === 'ATTACH_INVALID')
    expect(issue?.path).toBe('steps[1].attach')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toContain('"s2"')
    expect(issue?.message).toMatch(/before the email notice/)
  })

  test('ATTACH_INVALID when the attachment names an unknown step', () => {
    const errors = expectReject(baseDoc({ steps: [nav, download, output({ attach: 's99' })] }))
    const issue = errors.find((entry) => entry.code === 'ATTACH_INVALID')
    expect(issue?.path).toBe('steps[2].attach')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toContain('"s99"')
    expect(issue?.message).toMatch(/no step with that id exists/)
  })

  test('ATTACH_INVALID when the attachment names a step of another type', () => {
    const extract = {
      id: 's2',
      type: 'extract',
      set: 'total',
      target: { locators: ['css=#total'] },
      expect: {},
    }
    const errors = expectReject(baseDoc({ steps: [nav, extract, output({ attach: 's2' })] }))
    const issue = errors.find((entry) => entry.code === 'ATTACH_INVALID')
    expect(issue?.path).toBe('steps[2].attach')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toContain('"s2"')
    expect(issue?.message).toMatch(/not a download or save_page step/)
  })

  test('ATTACH_INVALID when a non-email output declares attach', () => {
    const errors = expectReject(
      baseDoc({ steps: [nav, download, output({ kind: 'local_file', path: 'Out/x.pdf', attach: 's2' })] }),
    )
    const issue = errors.find((entry) => entry.code === 'ATTACH_INVALID')
    expect(issue?.path).toBe('steps[2].attach')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toMatch(/only an email_notice output/)
  })

  test('ATTACH_INVALID when the output attaches itself', () => {
    const errors = expectReject(baseDoc({ steps: [nav, download, output({ attach: 's3' })] }))
    const issue = errors.find((entry) => entry.code === 'ATTACH_INVALID')
    expect(issue?.path).toBe('steps[2].attach')
    expect(issue?.stepId).toBe('s3')
    expect(issue?.message).toContain('"s3"')
  })

  test('save_page may be attached too', () => {
    const savePage = { id: 's2', type: 'save_page', saveAs: 'Archive/page.html', expect: {} }
    const result = validateWorkflow(baseDoc({ steps: [nav, savePage, output({ attach: 's2' })] }))
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })
})

describe('standing answers: cases (task 1.1 of add-readiness-check)', () => {
  const nav = { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} }
  const download = {
    id: 's2',
    type: 'download',
    effect: 'read',
    target: { locators: ['role=link[name=Download PDF]'] },
    expect: {},
  }

  test('accepts a full declaration naming a download item step', () => {
    const result = validateWorkflow(
      baseDoc({ cases: { item: 's2', nothingFound: 'succeed_empty', several: 'ask' }, steps: [nav, download] }),
    )
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.cases).toEqual({ item: 's2', nothingFound: 'succeed_empty', several: 'ask' })
  })

  test('accepts every item step type and every answer combination', () => {
    const extract = { id: 's2', type: 'extract', target: { locators: ['css=#total'] }, expect: {} }
    const click = {
      id: 's2',
      type: 'click',
      effect: 'read',
      target: { locators: ['role=button[name=Go]'] },
      expect: {},
    }
    for (const step of [download, extract, click]) {
      for (const nothingFound of ['succeed_empty', 'stop', 'ask'] as const) {
        for (const several of ['stop', 'ask'] as const) {
          const result = validateWorkflow(baseDoc({ cases: { item: 's2', nothingFound, several }, steps: [nav, step] }))
          if (!result.ok) throw new Error(JSON.stringify(result.errors))
        }
      }
    }
  })

  test('accepts a partial declaration: every field is optional', () => {
    for (const cases of [{ item: 's2' }, { nothingFound: 'ask' }, { several: 'stop' }, { item: 's2', several: 'stop' }]) {
      const result = validateWorkflow(baseDoc({ cases, steps: [nav, download] }))
      if (!result.ok) throw new Error(JSON.stringify(result.errors))
    }
  })

  test('a document without cases validates exactly as before', () => {
    const result = validateWorkflow(baseDoc({ steps: [nav, download] }))
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    expect(result.doc.cases).toBeUndefined()
  })

  test('CASES_ITEM_INVALID when the item names a missing step, naming cases.item', () => {
    const errors = expectReject(baseDoc({ cases: { item: 's99' }, steps: [nav, download] }))
    const issue = errors.find((entry) => entry.code === 'CASES_ITEM_INVALID')
    expect(issue?.path).toBe('cases.item')
    expect(issue?.message).toContain('cases.item')
    expect(issue?.message).toContain('"s99"')
    expect(issue?.message).toMatch(/no step with that id exists/)
  })

  test('CASES_ITEM_INVALID when the item names a navigate step (spec scenario)', () => {
    const errors = expectReject(baseDoc({ cases: { item: 's1' }, steps: [nav, download] }))
    const issue = errors.find((entry) => entry.code === 'CASES_ITEM_INVALID')
    expect(issue?.path).toBe('cases.item')
    expect(issue?.message).toContain('cases.item')
    expect(issue?.message).toContain('"s1"')
    expect(issue?.message).toMatch(/not a download, extract or click step/)
  })

  test('CASES_ITEM_INVALID for the other non-item types too (transform, output)', () => {
    const transform = { id: 's2', type: 'transform', set: 'label', fn: 'format_date', args: { value: '2026-10-01', pattern: 'MM.YYYY' } }
    const out = { id: 's2', type: 'output', kind: 'email_notice', to: 'owner' }
    for (const step of [transform, out]) {
      const errors = expectReject(baseDoc({ cases: { item: 's2' }, steps: [nav, step] }))
      expect(errors.map((entry) => entry.code)).toContain('CASES_ITEM_INVALID')
    }
  })

  test('an answer outside the vocabulary is a structural error (several: succeed_empty)', () => {
    const errors = expectReject(
      baseDoc({ cases: { item: 's2', nothingFound: 'stop', several: 'succeed_empty' }, steps: [nav, download] }),
    )
    expect(errors.map((issue) => issue.code)).toContain('ZOD_INVALID_VALUE')
  })
})

describe('workflow memory (add-workflow-memory task 1.2)', () => {
  const listExtract = {
    id: 'read',
    type: 'extract',
    set: 'products',
    target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Shop' } },
    expect: { textVisible: 'Shop' },
  }
  const collectStep = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'save',
    type: 'collect',
    source: 'products',
    columns: [
      { name: 'Name', locators: ['role=heading'] },
      { name: 'Link', locators: ['role=link'], read: 'link' },
    ],
    key: ['Link'],
    saveAs: 'WebChores/products.csv',
    ...overrides,
  })
  const collectDoc = (step: Record<string, unknown> = collectStep(), docOverrides: Record<string, unknown> = {}) => {
    const doc = baseDoc({
      steps: [
        { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: { textVisible: 'Portal' } },
        listExtract,
        step,
      ],
      ...docOverrides,
    })
    return doc
  }
  const rememberDoc = (input: Record<string, unknown>, docOverrides: Record<string, unknown> = {}) =>
    baseDoc({
      inputs: { page: input },
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: 'https://portal.supplier.example/?p={{page}}',
          expect: { textVisible: 'Portal' },
        },
        { id: 'last', type: 'extract', set: 'lastId', target: { locators: ['role=heading'] }, expect: { textVisible: 'Portal' } },
      ],
      ...docOverrides,
    })

  test('a remembered page and a collecting step validate', () => {
    for (const doc of [
      rememberDoc({ type: 'number', default: 1, remember: { add: 1 } }),
      rememberDoc({ type: 'text', default: 'A-1', remember: { from: 'lastId' } }),
      collectDoc(),
      collectDoc(collectStep({ saveAs: 'products-{{day}}.csv', mode: 'per_run' }), {
        inputs: { day: { type: 'text', default: 'x' } },
      }),
    ]) {
      const result = validateWorkflow(doc)
      if (!result.ok) throw new Error(JSON.stringify(result.errors))
    }
  })

  test('a remembered input without a default is refused and named', () => {
    const errors = expectReject(rememberDoc({ type: 'number', remember: { add: 1 } }))
    expect(errors.some((e) => e.code === 'REMEMBER_INVALID' && e.path.startsWith('inputs.page'))).toBe(true)
  })

  test('remember.from must name a variable a step sets', () => {
    const errors = expectReject(rememberDoc({ type: 'text', default: 'A', remember: { from: 'nothing' } }))
    expect(errors.find((e) => e.code === 'REMEMBER_INVALID')?.message).toContain('page')
  })

  test('add on a text input is refused', () => {
    expect(codesOf(rememberDoc({ type: 'text', default: '1', remember: { add: 1 } }))).toContain('REMEMBER_INVALID')
  })

  test('add and from together, or neither, are refused; add 0 too', () => {
    expect(codesOf(rememberDoc({ type: 'number', default: 1, remember: { add: 1, from: 'lastId' } }))).toContain('REMEMBER_INVALID')
    expect(codesOf(rememberDoc({ type: 'number', default: 1, remember: {} }))).toContain('REMEMBER_INVALID')
    expect(codesOf(rememberDoc({ type: 'number', default: 1, remember: { add: 0 } }))).toContain('REMEMBER_INVALID')
  })

  test('a remembered input refuses an idempotency key and catchUp each', () => {
    const input = { type: 'number', default: 1, remember: { add: 1 } }
    expect(codesOf(rememberDoc(input, { idempotencyKey: 'k-{{page}}' }))).toContain('IDEMPOTENCY_KEY_FORBIDDEN')
    const errors = expectReject(
      rememberDoc(input, {
        trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'Europe/Tallinn', catchUp: 'each' },
      }),
    )
    expect(errors.find((e) => e.code === 'CATCH_UP_FORBIDDEN')?.path).toBe('trigger.catchUp')
  })

  test('a watch workflow cannot remember or collect', () => {
    expect(codesOf({ ...rememberDoc({ type: 'number', default: 1, remember: { add: 1 } }), kind: 'watch' })).toContain('REMEMBER_INVALID')
    expect(codesOf({ ...collectDoc(), kind: 'watch' })).toContain('COLLECT_INVALID')
  })

  test('two row sources, or none, are refused', () => {
    expect(codesOf(collectDoc(collectStep({ values: { A: '1' } })))).toContain('COLLECT_INVALID')
    expect(codesOf(collectDoc(collectStep({ source: undefined })))).toContain('COLLECT_INVALID')
  })

  test('an unknown key column is refused and names the step', () => {
    const errors = expectReject(collectDoc(collectStep({ key: ['Missing'] })))
    expect(errors.find((e) => e.code === 'COLLECT_INVALID')?.stepId).toBe('save')
  })

  test('a source no earlier extract fills, or a single-value extract, is refused', () => {
    expect(codesOf(collectDoc(collectStep({ source: 'nothing' })))).toContain('COLLECT_INVALID')
    const doc = collectDoc()
    ;(doc.steps as Record<string, unknown>[])[1] = {
      ...listExtract,
      target: { locators: ['role=heading'] },
    }
    expect(codesOf(doc)).toContain('COLLECT_INVALID')
  })

  test('a list source needs columns, and a column needs exactly one way to be read', () => {
    expect(codesOf(collectDoc(collectStep({ columns: undefined, key: undefined })))).toContain('COLLECT_INVALID')
    expect(codesOf(collectDoc(collectStep({ columns: [{ name: 'Name' }], key: undefined })))).toContain('COLLECT_INVALID')
    expect(
      codesOf(collectDoc(collectStep({ columns: [{ name: 'Name', field: 'Name', locators: ['role=heading'] }], key: undefined }))),
    ).toContain('COLLECT_INVALID')
    expect(
      codesOf(collectDoc(collectStep({ columns: [{ name: 'Name', field: 'Name' }], key: undefined }))),
    ).toContain('COLLECT_INVALID')
  })

  test('a table source without columns keeps its headers and may name a key', () => {
    const doc = collectDoc(collectStep({ columns: undefined, key: ['Order'] }))
    ;(doc.steps as Record<string, unknown>[])[1] = {
      ...listExtract,
      target: { locators: ['role=row'], within: { role: 'table', containsText: 'Orders' } },
    }
    const result = validateWorkflow(doc)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
  })

  test('column locators follow the locator order', () => {
    const errors = expectReject(
      collectDoc(collectStep({ columns: [{ name: 'Name', locators: ['css=h2', 'role=heading'] }], key: undefined })),
    )
    expect(errors.some((e) => e.code === 'COLLECT_INVALID' && e.message.includes('reorder'))).toBe(true)
  })

  test('values give one row per run and check placeholders', () => {
    const ok = collectDoc(collectStep({ source: undefined, columns: undefined, values: { Price: '{{price}}' }, key: undefined }), {
      inputs: { price: { type: 'text', default: '1' } },
    })
    ;(ok.steps as Record<string, unknown>[]).splice(1, 1)
    const result = validateWorkflow(ok)
    if (!result.ok) throw new Error(JSON.stringify(result.errors))
    const bad = collectDoc(collectStep({ source: undefined, columns: undefined, values: { Price: '{{nope}}' }, key: undefined }))
    ;(bad.steps as Record<string, unknown>[]).splice(1, 1)
    expect(codesOf(bad)).toContain('PLACEHOLDER_UNKNOWN')
  })

  test('saveAs stays inside Downloads', () => {
    for (const saveAs of ['../products.csv', '/home/me/products.csv', 'C:\\p.csv', 'a/../../p.csv', 'products.txt']) {
      expect(codesOf(collectDoc(collectStep({ saveAs }))), saveAs).toContain('COLLECT_INVALID')
    }
    const ok = validateWorkflow(collectDoc(collectStep({ saveAs: 'WebChores/products.csv' })))
    expect(ok.ok).toBe(true)
  })

  test('append mode refuses a placeholder in saveAs, and two steps may not share a file', () => {
    expect(codesOf(collectDoc(collectStep({ saveAs: 'p-{{day}}.csv' }), { inputs: { day: { type: 'text', default: 'x' } } }))).toContain(
      'COLLECT_INVALID',
    )
    const doc = collectDoc()
    ;(doc.steps as Record<string, unknown>[]).push(collectStep({ id: 'save2' }))
    expect(codesOf(doc)).toContain('COLLECT_INVALID')
  })
})
