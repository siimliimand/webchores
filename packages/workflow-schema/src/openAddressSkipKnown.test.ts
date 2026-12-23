/**
 * `click.open: "address"` and `loop.skipKnown`
 * (ai-acts-and-investigates-on-its-own): validation, JSON Schema, approval
 * sentences and diff lines.
 */
import { describe, expect, test } from 'vitest'
import { diffWorkflows } from './diff'
import { runParity } from './parity'
import { describeChange, renderWorkflow } from './render'
import type { WorkflowDocument, WorkflowStep } from './schema'
import { validateWorkflow } from './validate'

const URL_LIST = 'https://jobs.example.com/list'

function doc(click: Record<string, unknown> = {}, loop: Record<string, unknown> = {}, extra: Record<string, unknown>[] = []): WorkflowDocument {
  return {
    id: 'wf-jobs',
    schema: '1.0',
    version: 1,
    name: 'Jobs',
    kind: 'fetch',
    permissions: { domains: ['jobs.example.com'], writes: false },
    inputs: {},
    steps: [
      { id: 'go', type: 'navigate', url: URL_LIST, expect: { elementPresent: 'css=li a' } },
      { id: 'each', type: 'loop', each: ['css=li a'], maxIterations: 20, steps: ['open', 'back'], ...loop },
      { id: 'open', type: 'click', effect: 'read', target: { locators: ['nth={{each_item}}|css=li a'] }, expect: { elementPresent: 'css=h1' }, ...click },
      { id: 'back', type: 'navigate', url: '{{each_page_url}}', expect: { elementPresent: 'css=li a' } },
      ...extra,
    ] as WorkflowStep[],
  }
}

const codes = (value: unknown): string[] => {
  const result = validateWorkflow(value)
  return result.ok ? [] : result.errors.map((issue) => issue.code)
}

describe('the two fields', () => {
  test('are accepted, by the validator and by the JSON Schema', () => {
    const value = doc({ open: 'address' }, { skipKnown: true })
    expect(codes(value)).toEqual([])
    expect(runParity([value, doc()]).violations).toEqual([])
    expect(runParity([value]).jsonSchemaOnlyAccepted).toEqual([])
  })

  test('open is only known on a click step, and only as "address"', () => {
    expect(codes(doc({ open: 'tab' }))).not.toEqual([])
    const onType = doc({}, {}, [{ id: 't', type: 'type', effect: 'read', open: 'address', value: 'x', target: { locators: ['css=input'] }, expect: {} }])
    expect(codes(onType)).not.toEqual([])
    expect(runParity([doc({ open: 'tab' }), onType]).results.map((r) => r.jsonSchemaAccepted)).toEqual([false, false])
  })

  test('skipKnown needs a repeat over the items of a list', () => {
    const value = doc({}, { each: undefined, skipKnown: true })
    delete (value.steps[1] as Record<string, unknown>)['each']
    ;(value.steps[2] as { target: { locators: string[] } }).target.locators = ['css=li a']
    ;(value.steps[3] as { url: string }).url = URL_LIST
    expect(codes(value)).toEqual(['LOOP_EACH_INVALID'])
  })
})

describe('the approval text', () => {
  test('a document without the fields reads as before', () => {
    const rendered = renderWorkflow(doc())
    expect(rendered.steps.join(' ')).not.toMatch(/own page|new since/)
    expect(rendered.steps[2]).toMatch(/^Click /)
    expect(rendered.memory).toEqual([])
  })

  test('says that each item\'s own page is opened and that only new items are done', () => {
    const rendered = renderWorkflow(doc({ open: 'address' }, { skipKnown: true }))
    expect(rendered.steps[2]).toContain("Open each item's own page")
    expect(rendered.steps[2]).not.toContain('Click ')
    expect(rendered.steps[1]).toContain('Only items that are new since the last successful run are done')
    expect(rendered.steps[1]).toContain('A test run does every item and remembers nothing.')
    expect(rendered.memory).toEqual([expect.stringContaining('new since the last successful run')])
  })

  test('the changes between versions name both', () => {
    const before = doc()
    const after = doc({ open: 'address' }, { skipKnown: true })
    const added = diffWorkflows(before, after).map((change) => describeChange(change, after))
    expect(added.join(' ')).toContain("it now opens each item's own page by its address instead of clicking")
    expect(added.join(' ')).toContain('it now does only items that are new since the last successful run')
    const removed = diffWorkflows(after, before).map((change) => describeChange(change, before))
    expect(removed.join(' ')).toContain('it now clicks instead of opening the item by its address')
    expect(removed.join(' ')).toContain('it now does every item again')
  })
})

describe('a condition on any of several words, in the approval sentence', () => {
  const loop = (branch: Record<string, unknown>): string => {
    const value = doc({}, { steps: ['open', 'read', 'check', 'back'] }, [
      { id: 'read', type: 'extract', target: { locators: ['beside=Skills'] }, set: 'skills', onFail: { retry: 1, then: 'pause' } },
      { id: 'check', type: 'branch', left: '{{skills}}', op: 'contains', right: 'TypeScript', ignoreCase: true, thenStep: 'back', ...branch },
    ])
    return renderWorkflow(value).steps.join('\n')
  }
  const more = [
    { left: '{{skills}}', op: 'contains', right: 'React', ignoreCase: true },
    { left: '{{skills}}', op: 'contains', right: 'Node', ignoreCase: true },
  ]

  test('names every word', () => {
    expect(loop({ any: more, elseStep: 'open', thenStep: 'read' })).toContain('Only items where "Skills" contains "TypeScript", "React" or "Node" (ignoring upper and lower case) are used')
  })

  test('names every word of a "does not contain" one too', () => {
    expect(loop({ any: more, elseStep: 'read' })).toContain('Only items where "Skills" does not contain "TypeScript", "React" and "Node" (ignoring upper and lower case) are used')
  })
})
