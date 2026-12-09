import { describe, expect, test } from 'vitest'
import { renderWorkflow } from './render'
import { SCHEMA_VERSION, type WorkflowDocument } from './schema'

/** One step of every type in the fixed vocabulary (compare included). */
const allTypesDoc: WorkflowDocument = {
  id: 'wf_all',
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'The everything workflow',
  kind: 'fetch',
  trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'Europe/Berlin', lateRunDays: 5 },
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: { month: { type: 'month', default: 'previous_month' } },
  idempotencyKey: 'statement:{{month}}',
  steps: [
    { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/{{month}}', expect: { textVisible: 'Statements' } },
    { id: 's2', type: 'click', effect: 'read', target: { locators: ['role=button[name=Search]'] }, expect: {} },
    { id: 's3', type: 'type', effect: 'read', target: { locators: ['label=Query'] }, value: '{{month}}', expect: {} },
    { id: 's4', type: 'select', effect: 'read', target: { locators: ['role=combobox[name=Month]', 'label=Month'] }, value: '{{month}}', expect: { fieldEquals: '{{month}}' } },
    { id: 's5', type: 'check', effect: 'read', target: { locators: ['role=checkbox[name=Archived]'] }, value: 'true', expect: {} },
    { id: 's6', type: 'wait_for', expect: { textVisible: 'Results', timeoutMs: 30000 } },
    { id: 's7', type: 'extract', target: { locators: ['css=#total'] }, expect: {} },
    { id: 's8', type: 'transform', set: 'label', fn: 'format_date', args: { value: '{{month}}', pattern: 'MM.YYYY' } },
    { id: 's9', type: 'assert', expect: { textVisible: 'Total', minBytes: 1000 } },
    { id: 's10', type: 'branch', left: '{{label}}', op: 'contains', right: '01', thenStep: 's11', elseStep: 's12' },
    { id: 's11', type: 'loop', over: 'label', while: { left: 'count', op: '<', right: '10' }, maxIterations: 50, steps: ['s2', 's3'] },
    { id: 's12', type: 'download', effect: 'read', target: { locators: ['role=link[name=Download PDF]'] }, saveAs: 'Statements/x-{{month}}.pdf', expect: { mime: 'application/pdf', minBytes: 10000, maxBytes: 5000000 } },
    { id: 's13', type: 'save_page', saveAs: 'Archive/page.html', expect: {} },
    { id: 's14', type: 'compare' },
    { id: 's15', type: 'output', kind: 'email_notice', to: 'owner', subject: 'Statement {{month}} ready' },
    { id: 's16', type: 'ask_human', question: 'Is this the right account?' },
  ],
  onFailure: { retry: 1, then: 'pause_and_notify' },
}

describe('renderWorkflow', () => {
  test('renders one sentence for each of the 16 step types', () => {
    const rendered = renderWorkflow(allTypesDoc)
    expect(rendered.steps).toHaveLength(16)
    const text = rendered.steps.join('\n')
    expect(rendered.steps[0]).toMatch(/^Open https:\/\/portal\.supplier\.example\//)
    expect(rendered.steps[1]).toContain('Click the "Search" button.')
    expect(rendered.steps[2]).toContain('Type')
    expect(rendered.steps[2]).toContain('the field labelled "Query"')
    expect(rendered.steps[3]).toContain('Select')
    expect(rendered.steps[3]).toContain('dropdown')
    expect(rendered.steps[4]).toContain('Tick')
    expect(rendered.steps[5]).toContain('Wait until')
    expect(rendered.steps[5]).toContain('within 30 seconds')
    expect(rendered.steps[6]).toContain('Read')
    expect(rendered.steps[7]).toContain('Compute "label"')
    expect(rendered.steps[7]).toContain('format_date')
    expect(rendered.steps[8]).toContain('Check that')
    expect(rendered.steps[8]).toContain('at least 1000 bytes')
    expect(rendered.steps[9]).toContain('continue at step "s11"')
    expect(rendered.steps[9]).toContain('otherwise continue at step "s12"')
    expect(rendered.steps[10]).toContain('Repeat the steps "s2", "s3"')
    expect(rendered.steps[10]).toContain('up to 50 times')
    expect(rendered.steps[10]).toContain('over label')
    expect(rendered.steps[10]).toContain('while "count" < "10"')
    expect(rendered.steps[11]).toContain('Download')
    expect(rendered.steps[11]).toContain('application/pdf')
    expect(rendered.steps[12]).toContain('Save the current page as "Archive/page.html"')
    expect(rendered.steps[13]).toContain('Compare two saved results')
    expect(rendered.steps[14]).toContain('Notify you by email')
    expect(rendered.steps[15]).toContain('Ask you:')
    expect(text).toContain('the month you pick')
  })

  test('renders unticking for check value false', () => {
    const doc = {
      ...allTypesDoc,
      trigger: undefined,
      steps: [{ ...allTypesDoc.steps[4], value: 'false' }],
    } as WorkflowDocument
    expect(renderWorkflow(doc).steps[0]).toContain('Untick')
  })

  test('builds the summary and site list from the document', () => {
    const rendered = renderWorkflow(allTypesDoc)
    expect(rendered.sites).toEqual(['portal.supplier.example'])
    expect(rendered.summary).toContain('The everything workflow')
    expect(rendered.summary).toContain('portal.supplier.example')
    expect(rendered.summary).toContain('cron "0 8 1 * *"')
    expect(rendered.summary).toContain('Europe/Berlin')
    expect(rendered.summary).toContain('up to 5 days late')
  })

  test('an on-demand workflow says so', () => {
    const doc = { ...allTypesDoc, trigger: undefined } as WorkflowDocument
    expect(renderWorkflow(doc).summary).toContain('runs only when you start it')
  })

  test('the default late window reads as until the next occurrence, capped at 7 days', () => {
    // Design decision 7 of add-offline-aware-scheduling: without declared
    // fields the summary must not claim the old flat 2-day window.
    const doc = {
      ...allTypesDoc,
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'Europe/Berlin' },
    } as WorkflowDocument
    const summary = renderWorkflow(doc).summary
    expect(summary).toContain('until the next one is due')
    expect(summary).toContain('at most 7 days late')
    expect(summary).not.toContain('2 days late')
  })

  test('declared inputs read naturally; computed values say where they came from', () => {
    const rendered = renderWorkflow(allTypesDoc)
    expect(rendered.steps[2]).toContain('the month you pick')
    expect(rendered.steps[9]).toContain('the "label" value computed earlier')
  })

  test('a within scope reads as "in the row that contains …" (design decision 3, harden-run-correctness)', () => {
    const scoped = {
      id: 's1',
      type: 'click',
      effect: 'read',
      target: {
        locators: ['role=link[name=Download]'],
        within: { role: 'row', containsText: '{{month}}' },
      },
      expect: {},
    }
    const rendered = renderWorkflow({ ...allTypesDoc, steps: [scoped] } as WorkflowDocument)
    // The placeholder keeps the renderer's style: "the month you pick".
    expect(rendered.steps[0]).toBe('Click the "Download" link in the row that contains "the month you pick".')

    // A container role outside the noun table falls back to the raw role.
    const literal = { ...scoped, target: { ...scoped.target, within: { role: 'tabpanel', containsText: 'Summary' } } }
    const literalRendered = renderWorkflow({ ...allTypesDoc, steps: [literal] } as WorkflowDocument)
    expect(literalRendered.steps[0]).toBe('Click the "Download" link in the tabpanel that contains "Summary".')

    // Steps without a scope are unchanged by the scope renderer.
    const unscoped = renderWorkflow(allTypesDoc)
    expect(unscoped.steps[1]).toBe('Click the "Search" button.')
  })

  test('the summary states the early sign-in check: on by default, skipped when declared off (design decision 10)', () => {
    const on = {
      ...allTypesDoc,
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'Europe/Berlin' },
    } as WorkflowDocument
    expect(renderWorkflow(on).summary).toContain('on the due day it checks early that you are signed in')

    const off = {
      ...allTypesDoc,
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'Europe/Berlin', earlyCheck: false },
    } as WorkflowDocument
    expect(renderWorkflow(off).summary).toContain('skips the early sign-in check')

    // Without a schedule there is no due day to check ahead of: say nothing.
    const onDemand = { ...allTypesDoc, trigger: undefined } as WorkflowDocument
    expect(renderWorkflow(onDemand).summary).not.toContain('sign-in check')
  })
})
