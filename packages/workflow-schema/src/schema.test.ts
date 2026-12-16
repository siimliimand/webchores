import { readFileSync } from 'node:fs'
import { globalConfig } from 'zod/v4/core'
import { describe, expect, test } from 'vitest'
import './index'
import {
  ACTING_STEP_TYPES,
  CHANGE_NOTE_MAX_LENGTH,
  PAGE_STEP_TYPES,
  SCHEMA_VERSION,
  STEP_TYPES,
  TARGET_STEP_TYPES,
  defaultTimeoutMs,
  parseLocator,
  workflowDocumentSchema,
} from './schema'

const finalPlanDoc: Record<string, unknown> = JSON.parse(
  readFileSync(new URL('../tests/corpus/valid-final-plan.json', import.meta.url), 'utf8'),
)

describe('config', () => {
  test('jitless is enabled before any schema is built (extension CSP forbids eval)', () => {
    expect(globalConfig.jitless).toBe(true)
  })
})

describe('step vocabulary', () => {
  test('exactly the 18 fixed v1 step types', () => {
    expect(STEP_TYPES).toHaveLength(18)
    expect([...STEP_TYPES]).toEqual([
      'navigate',
      'click',
      'type',
      'select',
      'check',
      'wait_for',
      'extract',
      'transform',
      'assert',
      'branch',
      'loop',
      'download',
      'save_page',
      'compare',
      'collect',
      'tab',
      'output',
      'ask_human',
    ])
  })

  test('acting steps are the five read-only-capable page actions', () => {
    expect([...ACTING_STEP_TYPES]).toEqual(['click', 'type', 'select', 'check', 'download'])
  })

  test('classification sets stay inside the vocabulary', () => {
    for (const type of [...PAGE_STEP_TYPES, ...ACTING_STEP_TYPES, ...TARGET_STEP_TYPES]) {
      expect(STEP_TYPES).toContain(type)
    }
  })
})

describe('structural schema', () => {
  test('accepts the canonical Final Plan example unchanged', () => {
    expect(workflowDocumentSchema.safeParse(finalPlanDoc).success).toBe(true)
  })

  test('rejects a foreign schema version', () => {
    const result = workflowDocumentSchema.safeParse({ ...finalPlanDoc, schema: '9.9' })
    expect(result.success).toBe(false)
  })

  test('rejects permissions.writes true', () => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    const permissions = structuredClone(doc.permissions) as Record<string, unknown>
    permissions.writes = true
    doc.permissions = permissions
    expect(workflowDocumentSchema.safeParse(doc).success).toBe(false)
  })

  test('rejects unknown step types such as upload', () => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    const steps = structuredClone(doc.steps) as unknown[]
    steps.push({ id: 's9', type: 'upload' })
    doc.steps = steps
    expect(workflowDocumentSchema.safeParse(doc).success).toBe(false)
  })

  test('is strict about unknown properties', () => {
    const result = workflowDocumentSchema.safeParse({ ...(finalPlanDoc as object), surprise: true })
    expect(result.success).toBe(false)
  })

  test('enforces the expect timeout range', () => {
    const tooSmall = structuredClone(finalPlanDoc) as Record<string, unknown>
    const stepsSmall = structuredClone(tooSmall.steps) as Array<Record<string, unknown>>
    stepsSmall[0] = { ...stepsSmall[0], expect: { textVisible: 'Statements', timeoutMs: 500 } }
    tooSmall.steps = stepsSmall

    const tooBig = structuredClone(finalPlanDoc) as Record<string, unknown>
    const stepsBig = structuredClone(tooBig.steps) as Array<Record<string, unknown>>
    stepsBig[0] = { ...stepsBig[0], expect: { textVisible: 'Statements', timeoutMs: 130_000 } }
    tooBig.steps = stepsBig

    expect(workflowDocumentSchema.safeParse(tooSmall).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(tooBig).success).toBe(false)
  })

  test('loop maxIterations is bounded 1..1000', () => {
    const step = { id: 'x', type: 'loop', steps: ['y'] }
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ ...step, maxIterations: 0 })).success,
    ).toBe(false)
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ ...step, maxIterations: 1001 })).success,
    ).toBe(false)
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ ...step, maxIterations: 100 })).success,
    ).toBe(true)
  })
})

function makeDocWithStep(step: unknown): Record<string, unknown> {
  return {
    id: 'wf_x',
    schema: SCHEMA_VERSION,
    version: 1,
    name: 'x',
    kind: 'fetch',
    permissions: { domains: ['a.example'], writes: false },
    inputs: {},
    steps: [{ id: 'y', type: 'navigate', url: 'https://a.example/', expect: {} }, step],
  }
}

describe('semantic-only rules are absent from the structural schema', () => {
  test('a page step without expect passes structurally', () => {
    const result = workflowDocumentSchema.safeParse(
      makeDocWithStep({ id: 'n', type: 'navigate', url: 'https://a.example/' }),
    )
    expect(result.success).toBe(true)
  })

  test('an acting step without effect passes structurally', () => {
    const result = workflowDocumentSchema.safeParse(
      makeDocWithStep({ id: 'c', type: 'click', target: { locators: ['role=button[name=Go]'] } }),
    )
    expect(result.success).toBe(true)
  })

  test('a loop without maxIterations passes structurally', () => {
    const result = workflowDocumentSchema.safeParse(makeDocWithStep({ id: 'l', type: 'loop', steps: ['y'] }))
    expect(result.success).toBe(true)
  })

  test('a compare step passes structurally (add-watch-workflows task 1.1)', () => {
    const result = workflowDocumentSchema.safeParse(
      makeDocWithStep({ id: 'k', type: 'compare', source: 'rows', key: ['orderNumber'], report: 'new', allowEmpty: true }),
    )
    expect(result.success).toBe(true)
  })

  test('a compare step without source is structurally invalid', () => {
    expect(workflowDocumentSchema.safeParse(makeDocWithStep({ id: 'k', type: 'compare' })).success).toBe(false)
  })

  test('a compare step rejects a bogus report mode and a non-array key', () => {
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ id: 'k', type: 'compare', source: 'rows', report: 'everything' }))
        .success,
    ).toBe(false)
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ id: 'k', type: 'compare', source: 'rows', key: 'orderNumber' }))
        .success,
    ).toBe(false)
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ id: 'k', type: 'compare', source: 'rows', key: [''] })).success,
    ).toBe(false)
  })

  test('a compare step stays strict about unknown properties', () => {
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ id: 'k', type: 'compare', source: 'rows', against: 'old' }))
        .success,
    ).toBe(false)
  })

  test('a collect step passes structurally (add-workflow-memory task 1.1)', () => {
    const result = workflowDocumentSchema.safeParse(
      makeDocWithStep({
        id: 'save',
        type: 'collect',
        source: 'products',
        columns: [
          { name: 'Name', locators: ['role=heading'] },
          { name: 'Link', locators: ['role=link'], read: 'link' },
        ],
        key: ['Link'],
        mode: 'append',
        onEmpty: 'stop',
        saveAs: 'WebChores/products.csv',
        separator: 'comma',
      }),
    )
    expect(result.success).toBe(true)
  })

  test('a collect step needs saveAs and stays strict', () => {
    expect(workflowDocumentSchema.safeParse(makeDocWithStep({ id: 's', type: 'collect', source: 'p' })).success).toBe(false)
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ id: 's', type: 'collect', source: 'p', saveAs: 'a.csv', mode: 'x' }))
        .success,
    ).toBe(false)
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ id: 's', type: 'collect', source: 'p', saveAs: 'a.csv', extra: 1 }))
        .success,
    ).toBe(false)
  })

  test('a remembered input passes structurally and stays strict', () => {
    const withInput = (input: unknown): Record<string, unknown> => {
      const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
      doc.inputs = { page: input }
      return doc
    }
    expect(
      workflowDocumentSchema.safeParse(withInput({ type: 'number', default: 1, remember: { add: 1 } })).success,
    ).toBe(true)
    expect(
      workflowDocumentSchema.safeParse(withInput({ type: 'text', default: 'A', remember: { from: 'lastId' } })).success,
    ).toBe(true)
    expect(workflowDocumentSchema.safeParse(withInput({ type: 'number', remember: { add: 1.5 } })).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(withInput({ type: 'number', remember: { step: 1 } })).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(withInput({ type: 'text', remember: { from: 'not valid' } })).success).toBe(false)
  })

  test('kind accepts fetch and watch and nothing else (add-watch-workflows task 1.1)', () => {
    const withKind = (kind: unknown): Record<string, unknown> => {
      const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
      doc.kind = kind
      return doc
    }
    expect(workflowDocumentSchema.safeParse(withKind('fetch')).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withKind('watch')).success).toBe(true)
    const result = workflowDocumentSchema.safeParse(withKind('monitor'))
    expect(result.success).toBe(false)
    if (result.success) return
    expect(result.error.issues[0]?.message).toContain('fetch')
    expect(result.error.issues[0]?.message).toContain('watch')
  })

  test('an output step with a bogus attach passes structurally (validated semantically)', () => {
    // add-email-file-attachments task 1.1: `attach` is a plain optional string
    // here; which step it names is ATTACH_INVALID's job in validate.ts.
    const result = workflowDocumentSchema.safeParse(
      makeDocWithStep({ id: 'o', type: 'output', kind: 'email_notice', attach: 'ghost' }),
    )
    expect(result.success).toBe(true)
  })

  test('conflicting late windows pass structurally', () => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    const trigger = structuredClone(doc.trigger) as Record<string, unknown>
    trigger.lateRunHours = 6
    doc.trigger = trigger
    expect(workflowDocumentSchema.safeParse(doc).success).toBe(true)
  })
})

describe('save_page kind (task 7.7)', () => {
  const savePageBase = { id: 'sp', type: 'save_page', saveAs: 'page.html', expect: {} }

  test('accepts both kinds, and kind stays optional (absent = html)', () => {
    expect(workflowDocumentSchema.safeParse(makeDocWithStep({ ...savePageBase, kind: 'html' })).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(makeDocWithStep({ ...savePageBase, kind: 'text' })).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(makeDocWithStep(savePageBase)).success).toBe(true)
  })

  test('rejects a kind outside the vocabulary (forward-compat strictness intact)', () => {
    expect(workflowDocumentSchema.safeParse(makeDocWithStep({ ...savePageBase, kind: 'pdf' })).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(makeDocWithStep({ ...savePageBase, kind: 'mhtml' })).success).toBe(false)
  })

  test('stays strict about unknown save_page properties', () => {
    expect(
      workflowDocumentSchema.safeParse(makeDocWithStep({ ...savePageBase, kind: 'html', mhtml: true })).success,
    ).toBe(false)
  })
})

describe('trigger catch-up policy (design decision 6, add-offline-aware-scheduling)', () => {
  const withTrigger = (trigger: Record<string, unknown>): Record<string, unknown> => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    doc.trigger = trigger
    return doc
  }

  test('accepts catchUp each and latest, and stays optional when absent', () => {
    const base = structuredClone(finalPlanDoc) as Record<string, unknown>
    const trigger = structuredClone(base.trigger) as Record<string, unknown>
    expect(workflowDocumentSchema.safeParse(base).success).toBe(true) // no catchUp at all
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...trigger, catchUp: 'each' })).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...trigger, catchUp: 'latest' })).success).toBe(true)
  })

  test('rejects a catchUp outside the vocabulary', () => {
    const base = structuredClone(finalPlanDoc) as Record<string, unknown>
    const trigger = structuredClone(base.trigger) as Record<string, unknown>
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...trigger, catchUp: 'all' })).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...trigger, catchUp: 'LATEST' })).success).toBe(false)
  })

  test('stays strict about unknown trigger properties next to catchUp', () => {
    const base = structuredClone(finalPlanDoc) as Record<string, unknown>
    const trigger = structuredClone(base.trigger) as Record<string, unknown>
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...trigger, catchUp: 'each', catch_up: 'each' })).success).toBe(
      false,
    )
  })
})

describe('target within scope (design decision 3, harden-run-correctness)', () => {
  const docWithWithin = (within: unknown): Record<string, unknown> =>
    makeDocWithStep({
      id: 'c',
      type: 'click',
      effect: 'read',
      expect: {},
      target: { locators: ['role=link[name=Download]'], within },
    })

  test('accepts role + containsText, and stays optional when absent', () => {
    expect(
      workflowDocumentSchema.safeParse(
        makeDocWithStep({
          id: 'c',
          type: 'click',
          effect: 'read',
          expect: {},
          target: { locators: ['role=link[name=Download]'] },
        }),
      ).success,
    ).toBe(true)
    expect(
      workflowDocumentSchema.safeParse(docWithWithin({ role: 'row', containsText: 'October 2026' })).success,
    ).toBe(true)
    expect(
      workflowDocumentSchema.safeParse(docWithWithin({ role: 'row', containsText: '{{monthLabel}}' })).success,
    ).toBe(true)
  })

  test('a nested scope is structurally impossible: within carries no target of its own', () => {
    expect(
      workflowDocumentSchema.safeParse(
        docWithWithin({ role: 'row', containsText: 'x', within: { role: 'cell', containsText: 'y' } }),
      ).success,
    ).toBe(false)
  })

  test('rejects unknown properties, and an empty role or containsText', () => {
    expect(workflowDocumentSchema.safeParse(docWithWithin({ role: 'row', containsText: 'x', locator: 'css=#r' })).success).toBe(
      false,
    )
    expect(workflowDocumentSchema.safeParse(docWithWithin({ role: '', containsText: 'x' })).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(docWithWithin({ role: 'row', containsText: '' })).success).toBe(false)
  })
})

describe('trigger earlyCheck (design decision 10, harden-run-correctness)', () => {
  const withTrigger = (trigger: Record<string, unknown>): Record<string, unknown> => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    doc.trigger = trigger
    return doc
  }
  const baseTrigger = { type: 'schedule', cron: '0 8 1 * *', timezone: 'Europe/Berlin' }

  test('accepts true and false, and stays optional when absent (absent = on)', () => {
    expect(workflowDocumentSchema.safeParse(withTrigger(baseTrigger)).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...baseTrigger, earlyCheck: true })).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...baseTrigger, earlyCheck: false })).success).toBe(true)
  })

  test('rejects a non-boolean earlyCheck', () => {
    expect(workflowDocumentSchema.safeParse(withTrigger({ ...baseTrigger, earlyCheck: 'off' })).success).toBe(false)
  })

  test('stays strict about unknown trigger properties next to earlyCheck', () => {
    expect(
      workflowDocumentSchema.safeParse(withTrigger({ ...baseTrigger, earlyCheck: false, early_check: false }))
        .success,
    ).toBe(false)
  })
})

describe('locators', () => {
  test('parses every locator class with its contractual rank', () => {
    expect(parseLocator('role=button[name=Search]')).toEqual({ kind: 'role', rank: 0 })
    expect(parseLocator('label=Month')).toEqual({ kind: 'label', rank: 1 })
    expect(parseLocator('attr:data-testid=submit')).toEqual({ kind: 'attr', rank: 2 })
    expect(parseLocator('text=Next page')).toEqual({ kind: 'text', rank: 3 })
    expect(parseLocator('css=#results > li')).toEqual({ kind: 'css', rank: 4 })
    expect(parseLocator('pos=120,80')).toEqual({ kind: 'pos', rank: 5 })
  })

  test('rejects unknown locator syntax', () => {
    expect(parseLocator('xpath=//button')).toBeNull()
    expect(parseLocator('role=')).toBeNull()
    expect(parseLocator('pos=1;2')).toBeNull()
    expect(parseLocator('')).toBeNull()
  })

  // Parity with the interpreter's resolver (packages/interpreter/src/locators.ts):
  // the validator must accept exactly what the resolver accepts. The resolver's
  // value patterns carry the dotall `s` flag — capture emits raw textContent,
  // which for pretty-printed markup contains newlines (the recorder's
  // textCandidate caps it at 200 chars but never squashes it) — and its role
  // form allows an EMPTY [name=]. Any divergence here refuses at Stop a
  // recording the interpreter would happily run.
  test('accepts multi-line values exactly where the resolver does (dotall parity)', () => {
    expect(parseLocator('text=All months\nJanuary 2026\nFebruary 2026')).toEqual({ kind: 'text', rank: 3 })
    expect(parseLocator('label=Month\nfilter')).toEqual({ kind: 'label', rank: 1 })
    expect(parseLocator('attr:data-testid=submit\nform')).toEqual({ kind: 'attr', rank: 2 })
    expect(parseLocator('css=#a >\nli')).toEqual({ kind: 'css', rank: 4 })
    // A newline in the MIDDLE of a role= form stays unknown: the role class
    // has no dotall value part (only its [name=…] bracket group, which a
    // negated character class — not `.` — scans).
    expect(parseLocator('role=button\n[name=Search]')).toBeNull()
    expect(parseLocator('pos=1\n,2')).toBeNull()
  })

  test('mirrors the resolver’s optional empty role name ([name=])', () => {
    expect(parseLocator('role=button[name=]')).toEqual({ kind: 'role', rank: 0 })
    expect(parseLocator('role=button[name=Search]')).toEqual({ kind: 'role', rank: 0 })
  })
})

describe('changeNote (task 1.1, add-version-history-and-diff)', () => {
  const withNote = (changeNote: unknown): Record<string, unknown> => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    doc.changeNote = changeNote
    return doc
  }
  const note = 'Fixed: the order link moved to the account page, so step 1 now opens there instead.'

  test('accepts a plain-text note, and stays optional when absent', () => {
    const absent = structuredClone(finalPlanDoc) as Record<string, unknown>
    delete absent.changeNote
    expect(workflowDocumentSchema.safeParse(absent).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withNote(note)).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withNote('')).success).toBe(true)
  })

  test('rejects a note over the 500-character cap, naming the change note', () => {
    const result = workflowDocumentSchema.safeParse(withNote('x'.repeat(501)))
    expect(result.success).toBe(false)
    if (result.success) return
    const issue = result.error.issues.find((candidate) => candidate.path.join('.') === 'changeNote')
    expect(issue, 'an issue at path changeNote').toBeDefined()
    expect(issue?.message).toContain('changeNote')
    expect(issue?.message).toContain('500')
  })

  test('accepts exactly 500 characters and rejects 501 (the cap boundary)', () => {
    expect(workflowDocumentSchema.safeParse(withNote('x'.repeat(500))).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withNote('x'.repeat(501))).success).toBe(false)
  })

  test('stays strict about the value type', () => {
    expect(workflowDocumentSchema.safeParse(withNote(42)).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(withNote({ text: 'no markup objects' })).success).toBe(false)
  })

  test('the exported cap matches the schema rule', () => {
    expect(CHANGE_NOTE_MAX_LENGTH).toBe(500)
  })
})

describe('buildMode (task 1.1, add-guided-builder)', () => {
  const withBuildMode = (buildMode: unknown): Record<string, unknown> => {
    const doc = structuredClone(finalPlanDoc) as Record<string, unknown>
    doc.buildMode = buildMode
    return doc
  }

  test('accepts every vocabulary value, and stays optional when absent (pre-field documents stay valid)', () => {
    const absent = structuredClone(finalPlanDoc) as Record<string, unknown>
    delete absent.buildMode
    expect(workflowDocumentSchema.safeParse(absent).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withBuildMode('guided')).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withBuildMode('recorded')).success).toBe(true)
    expect(workflowDocumentSchema.safeParse(withBuildMode('imported')).success).toBe(true)
  })

  test('rejects a value outside the vocabulary, naming the field', () => {
    const result = workflowDocumentSchema.safeParse(withBuildMode('chat'))
    expect(result.success).toBe(false)
    if (result.success) return
    const issue = result.error.issues.find((candidate) => candidate.path.join('.') === 'buildMode')
    expect(issue, 'an issue at path buildMode').toBeDefined()
    expect(issue?.message).toContain('buildMode')
  })

  test('rejects a non-string buildMode', () => {
    expect(workflowDocumentSchema.safeParse(withBuildMode(42)).success).toBe(false)
    expect(workflowDocumentSchema.safeParse(withBuildMode({ from: 'guided' })).success).toBe(false)
  })
})

describe('constants', () => {
  test('defaultTimeoutMs is 15 seconds', () => {
    expect(defaultTimeoutMs).toBe(15_000)
  })
})
