import { describe, expect, test } from 'vitest'
import { evaluateReadiness, type ReadinessEvidence, type ReadinessItem } from './readiness'
import { SCHEMA_VERSION, type WorkflowDocument, type WorkflowStep } from './schema'

/**
 * Readiness checklist cases (task 1.2 of add-readiness-check). Every test
 * names the criterion it exercises and the status it expects, built from one
 * small base document so each test states exactly one thing about it.
 */

const nav: WorkflowStep = {
  id: 'nav',
  type: 'navigate',
  url: 'https://portal.supplier.example/statements',
  expect: { textVisible: 'Statements' },
}

const download: WorkflowStep = {
  id: 'get',
  type: 'download',
  effect: 'read',
  target: { locators: ['role=link[name=Download PDF]'] },
  saveAs: 'statement.pdf',
  expect: { mime: 'application/pdf' },
}

const notice: WorkflowStep = { id: 'done', type: 'output', kind: 'email_notice', to: 'owner', subject: 'Statement', attach: 'get' }

const baseDoc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: 'wf_ready',
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'Monthly statement',
  kind: 'fetch',
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: { month: { type: 'month', default: 'previous_month' } },
  cases: { item: 'get', nothingFound: 'succeed_empty', several: 'ask' },
  steps: [nav, download, notice],
  ...overrides,
})

const fullEvidence: ReadinessEvidence = {
  selfTest: { outcome: 'pass' },
  trials: [
    { inputs: { month: '2026-08' }, confirmed: true },
    { inputs: { month: '2026-07' }, confirmed: true },
  ],
}

function itemById(items: ReadinessItem[], id: string): ReadinessItem {
  const item = items.find((entry) => entry.id === id)
  if (item === undefined) throw new Error(`expected a readiness item with id ${id}`)
  return item
}

function statusOf(doc: WorkflowDocument, evidence: ReadinessEvidence, id: string): ReadinessItem {
  return itemById(evaluateReadiness(doc, evidence).items, id)
}

describe('evaluateReadiness — inputs named', () => {
  test('passes when the item step uses only declared inputs', () => {
    const doc = baseDoc({
      steps: [
        {
          id: 'nav',
          type: 'navigate',
          url: 'https://portal.supplier.example/{{month}}',
          expect: { textVisible: 'Statements' },
        },
        {
          id: 'get',
          type: 'download',
          effect: 'read',
          target: { locators: ['role=link[name=Download PDF]'] },
          saveAs: 'statement-{{month}}.pdf',
          expect: { textVisible: '{{month}}' },
        },
      ],
    })
    const item = statusOf(doc, fullEvidence, 'inputs-named')
    expect(item.status).toBe('pass')
    expect(item.reason).toContain('month')
  })

  test('passes when the item step needs no input values at all', () => {
    const item = statusOf(baseDoc(), fullEvidence, 'inputs-named')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/needs no input values/)
  })

  test('passes through an earlier transform variable, like the validator does', () => {
    const doc = baseDoc({
      steps: [
        { id: 'prep', type: 'transform', set: 'label', fn: 'format_date', args: { value: '{{month}}', pattern: 'MM.YYYY' } },
        {
          id: 'get',
          type: 'download',
          effect: 'read',
          target: { locators: ['role=link[name=Download PDF]'] },
          saveAs: '{{label}}.pdf',
          expect: {},
        },
      ],
    })
    expect(statusOf(doc, fullEvidence, 'inputs-named').status).toBe('pass')
  })

  test('fails naming the placeholders that resolve to nothing', () => {
    const brokenDownload = {
      ...download,
      saveAs: '{{bogus}}.pdf',
      expect: { fieldEquals: '{{also_bogus}}' },
    }
    const doc = baseDoc({ steps: [nav, brokenDownload] })
    const item = statusOf(doc, fullEvidence, 'inputs-named')
    expect(item.status).toBe('fail')
    expect(item.reason).toContain('{{bogus}}')
    expect(item.reason).toContain('{{also_bogus}}')
    expect(item.reason).toMatch(/Declare each as an input/)
  })

  test('is missing when cases.item names no step yet', () => {
    const doc = baseDoc({ cases: { nothingFound: 'succeed_empty', several: 'ask' } })
    const item = statusOf(doc, fullEvidence, 'inputs-named')
    expect(item.status).toBe('missing')
    expect(item.reason).toMatch(/cases\.item/)
  })
})

describe('evaluateReadiness — results defined', () => {
  test('passes when the item step declares a non-empty expect', () => {
    const item = statusOf(baseDoc(), fullEvidence, 'results-defined')
    expect(item.status).toBe('pass')
    expect(item.reason).toContain('"get"')
  })

  test('passes for a download without an expect: it fails by itself when no file arrives', () => {
    const doc = baseDoc({ steps: [nav, { ...download, expect: {} }] })
    expect(statusOf(doc, fullEvidence, 'results-defined')).toMatchObject({ status: 'pass', reason: expect.stringMatching(/waits for its file/) })
  })

  test('fails when an item step that is no download declares an empty expect', () => {
    const doc = baseDoc({ steps: [nav, { id: 'get', type: 'click', effect: 'read', target: { locators: ['text=Show'] }, expect: {} }] })
    const item = statusOf(doc, fullEvidence, 'results-defined')
    expect(item.status).toBe('fail')
    expect(item.reason).toMatch(/add an expect/)
  })

  test('is missing when cases.item names no step yet', () => {
    const item = statusOf(baseDoc({ cases: {} }), fullEvidence, 'results-defined')
    expect(item.status).toBe('missing')
  })
})

describe('evaluateReadiness — effects settled', () => {
  test('passes when every acting step declares its effect', () => {
    const item = statusOf(baseDoc(), fullEvidence, 'effects-settled')
    expect(item.status).toBe('pass')
    expect(item.reason).toContain('get')
  })

  test('passes when stored confirmations cover the steps without a recorded answer', () => {
    const doc = baseDoc({ steps: [nav, { ...download, effect: undefined }] })
    const item = statusOf(doc, { effectConfirmedStepIds: ['get'] }, 'effects-settled')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/only show results/)
  })

  test('is missing when an acting step has neither an answer nor a confirmation', () => {
    const doc = baseDoc({ steps: [nav, { ...download, effect: undefined }] })
    const item = statusOf(doc, {}, 'effects-settled')
    expect(item.status).toBe('missing')
    expect(item.reason).toContain('"get"')
    expect(item.reason).toMatch(/only shows results/)
  })

  test('fails when an acting step declares write', () => {
    const doc = baseDoc({ steps: [nav, { ...download, effect: 'write' }] })
    const item = statusOf(doc, fullEvidence, 'effects-settled')
    expect(item.status).toBe('fail')
    expect(item.reason).toMatch(/writes to the page/)
  })

  test('passes for a document with no acting steps at all', () => {
    const doc = baseDoc({ steps: [nav] })
    expect(statusOf(doc, {}, 'effects-settled').status).toBe('pass')
  })
})

describe('evaluateReadiness — the two standing questions', () => {
  test('empty case passes and restates the answer in plain words', () => {
    const item = statusOf(baseDoc(), fullEvidence, 'empty-case-answered')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/nothing is found, finish without a file/)
  })

  test('empty case is missing while the question is unanswered', () => {
    const doc = baseDoc({ cases: { item: 'get', several: 'ask' } })
    expect(statusOf(doc, fullEvidence, 'empty-case-answered').status).toBe('missing')
  })

  test('several case passes and restates the answer in plain words', () => {
    const item = statusOf(baseDoc(), fullEvidence, 'several-case-answered')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/several match, pause and ask me/)
  })

  test('several case is missing while the question is unanswered', () => {
    const doc = baseDoc({ cases: { item: 'get', nothingFound: 'stop' } })
    expect(statusOf(doc, fullEvidence, 'several-case-answered').status).toBe('missing')
  })

  test('a stop answer restates stopping the run', () => {
    const doc = baseDoc({ cases: { item: 'get', nothingFound: 'stop', several: 'stop' } })
    expect(statusOf(doc, fullEvidence, 'empty-case-answered').reason).toMatch(/nothing is found, stop the run/)
    expect(statusOf(doc, fullEvidence, 'several-case-answered').reason).toMatch(/several match, stop the run/)
  })
})

describe('evaluateReadiness — replay passed', () => {
  test('passes only from a stored passing self-test', () => {
    const item = statusOf(baseDoc(), { selfTest: { outcome: 'pass' } }, 'replay-passed')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/matched the recording/)
  })

  test('fails naming the first mismatch the report stored', () => {
    const item = statusOf(baseDoc(), { selfTest: { outcome: 'fail', firstMismatch: 'step "get": file type' } }, 'replay-passed')
    expect(item.status).toBe('fail')
    expect(item.reason).toContain('step "get": file type')
  })

  test('fails without a named mismatch when the report carries none', () => {
    expect(statusOf(baseDoc(), { selfTest: { outcome: 'fail' } }, 'replay-passed').status).toBe('fail')
  })

  test('is missing when the self-test has not run for this version', () => {
    const item = statusOf(baseDoc(), {}, 'replay-passed')
    expect(item.status).toBe('missing')
    expect(item.reason).toMatch(/this version/)
  })
})

describe('evaluateReadiness — two more items passed', () => {
  test('passes after two confirmed trial runs', () => {
    const item = statusOf(baseDoc(), fullEvidence, 'trials-confirmed')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/Two trial runs/)
  })

  test('passes on the stored no-other-items answer', () => {
    const item = statusOf(baseDoc(), { noOtherItems: true }, 'trials-confirmed')
    expect(item.status).toBe('pass')
    expect(item.reason).toMatch(/no other items/)
  })

  test('fails naming a trial run the user did not confirm', () => {
    const evidence: ReadinessEvidence = {
      trials: [
        { inputs: { month: '2026-08' }, confirmed: true },
        { inputs: { month: '2026-07' }, confirmed: false },
      ],
    }
    const item = statusOf(baseDoc(), evidence, 'trials-confirmed')
    expect(item.status).toBe('fail')
    expect(item.reason).toContain('month "2026-07"')
    expect(item.reason).toMatch(/not confirmed/)
  })

  test('a rejected run keeps the criterion failed even with the no-other-items answer', () => {
    const evidence: ReadinessEvidence = { trials: [{ inputs: { month: '2026-07' }, confirmed: false }], noOtherItems: true }
    expect(statusOf(baseDoc(), evidence, 'trials-confirmed').status).toBe('fail')
  })

  test('is missing with no trials confirmed yet', () => {
    const item = statusOf(baseDoc(), {}, 'trials-confirmed')
    expect(item.status).toBe('missing')
    expect(item.reason).toMatch(/No trial runs confirmed yet/)
  })

  test('passes by itself when the workflow has no inputs, unless a result was rejected', () => {
    const doc = { ...baseDoc(), inputs: {} }
    expect(statusOf(doc, {}, 'trials-confirmed')).toMatchObject({ status: 'pass', reason: expect.stringMatching(/no values to fill in/) })
    expect(statusOf(doc, { trials: [{ inputs: {}, confirmed: false }] }, 'trials-confirmed').status).toBe('fail')
  })

  test('is missing with only one of two trials confirmed', () => {
    const evidence: ReadinessEvidence = { trials: [{ inputs: { month: '2026-08' }, confirmed: true }] }
    const item = statusOf(baseDoc(), evidence, 'trials-confirmed')
    expect(item.status).toBe('missing')
    expect(item.reason).toMatch(/One of two/)
  })
})

describe('evaluateReadiness — overall', () => {
  test('ready only when every item passes', () => {
    expect(evaluateReadiness(baseDoc(), fullEvidence)).toMatchObject({ ready: true })
  })

  test('one missing item keeps the workflow not ready', () => {
    const doc = baseDoc({ steps: [nav, { ...download, effect: undefined }] })
    const evidence: ReadinessEvidence = {
      selfTest: { outcome: 'pass' },
      effectConfirmedStepIds: [],
      trials: [
        { inputs: { month: '2026-08' }, confirmed: true },
        { inputs: { month: '2026-07' }, confirmed: true },
      ],
    }
    const report = evaluateReadiness(doc, evidence)
    expect(report.ready).toBe(false)
    expect(report.items.filter((item) => item.status === 'missing').map((item) => item.id)).toEqual([
      'effects-settled',
    ])
  })

  test('an empty-evidence document reports the stored-answer items as missing', () => {
    const report = evaluateReadiness(baseDoc(), {})
    expect(report.ready).toBe(false)
    expect(report.items.map((item) => item.status)).toEqual([
      'pass',
      'pass',
      'pass',
      'pass',
      'pass',
      'missing',
      'missing',
    ])
  })
})
