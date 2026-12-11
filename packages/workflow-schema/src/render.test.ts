import { describe, expect, test } from 'vitest'
import { renderWorkflow, describeChange } from './render'
import type { WorkflowChange } from './diff'
import { SCHEMA_VERSION, type WorkflowDocument, type WorkflowStep } from './schema'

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
    { id: 's7', type: 'extract', set: 'rows', target: { locators: ['css=#results tbody tr'], within: { role: 'table', containsText: 'Results' } }, expect: {} },
    { id: 's8', type: 'transform', set: 'label', fn: 'format_date', args: { value: '{{month}}', pattern: 'MM.YYYY' } },
    { id: 's9', type: 'assert', expect: { textVisible: 'Total', minBytes: 1000 } },
    { id: 's10', type: 'branch', left: '{{label}}', op: 'contains', right: '01', thenStep: 's11', elseStep: 's12' },
    { id: 's11', type: 'loop', over: 'label', while: { left: 'count', op: '<', right: '10' }, maxIterations: 50, steps: ['s2', 's3'] },
    { id: 's12', type: 'download', effect: 'read', target: { locators: ['role=link[name=Download PDF]'] }, saveAs: 'Statements/x-{{month}}.pdf', expect: { mime: 'application/pdf', minBytes: 10000, maxBytes: 5000000 } },
    { id: 's13', type: 'save_page', saveAs: 'Archive/page.html', expect: {} },
    { id: 's14', type: 'compare', source: 'rows' },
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
    expect(rendered.steps[13]).toContain('Report new items in the table that contains "Results"')
    expect(rendered.steps[13]).toContain('recognising each item by its whole text')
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

  test('an attached notice names the attached step and says the file passes through our server (add-email-file-attachments task 1.1)', () => {
    const download: WorkflowStep = {
      id: 's1',
      type: 'download',
      effect: 'read',
      target: { locators: ['role=link[name=Download PDF]'] },
      saveAs: 'Statements/statement.pdf',
      expect: {},
    }
    const withSubject = [
      download,
      {
        id: 's2',
        type: 'output',
        kind: 'email_notice',
        to: 'owner',
        subject: 'Statement ready',
        attach: 's1',
      },
    ] as WorkflowStep[]
    const rendered = renderWorkflow({ ...allTypesDoc, steps: withSubject } as WorkflowDocument)
    expect(rendered.steps[1]).toBe('Email you the file from step "s1" with the subject "Statement ready" — the file passes through our server on its way to your email address.')

    const withoutSubject = [download, { id: 's2', type: 'output', kind: 'email_notice', to: 'owner', attach: 's1' }] as WorkflowStep[]
    const plain = renderWorkflow({ ...allTypesDoc, steps: withoutSubject } as WorkflowDocument)
    expect(plain.steps[1]).toBe('Email you the file from step "s1" — the file passes through our server on its way to your email address.')
  })

  test('an email notice without an attachment renders exactly as before', () => {
    const rendered = renderWorkflow(allTypesDoc)
    expect(rendered.steps[14]).toBe('Notify you by email with the subject "Statement the month you pick ready".')
  })

  test('a local-file output renders exactly as before', () => {
    const steps = [{ id: 's1', type: 'output', kind: 'local_file', path: 'Archive/result.txt' }]
    const rendered = renderWorkflow({ ...allTypesDoc, steps } as WorkflowDocument)
    expect(rendered.steps[0]).toBe('Save the result as a local file at "Archive/result.txt".')
  })

  test('a save_page sentence names what each kind saves (fix-save-page-visible-text task 2.2)', () => {
    const textWithSaveAs = [
      { id: 's1', type: 'save_page', kind: 'text', saveAs: 'Archive/page.txt' },
    ] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: textWithSaveAs } as WorkflowDocument).steps[0]).toBe(
      "Save the page's visible text as \"Archive/page.txt\".",
    )
    const textWithoutSaveAs = [{ id: 's1', type: 'save_page', kind: 'text' }] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: textWithoutSaveAs } as WorkflowDocument).steps[0]).toBe(
      "Save the page's visible text.",
    )

    const htmlWithSaveAs = [
      { id: 's1', type: 'save_page', kind: 'html', saveAs: 'Archive/page.html' },
    ] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: htmlWithSaveAs } as WorkflowDocument).steps[0]).toBe(
      'Save the current page as "Archive/page.html".',
    )
    const htmlWithoutSaveAs = [{ id: 's1', type: 'save_page', kind: 'html' }] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: htmlWithoutSaveAs } as WorkflowDocument).steps[0]).toBe(
      'Save the current page.',
    )

    // Absent kind means html (the schema default): the same whole-page sentence.
    const defaultKindWithSaveAs = [{ id: 's1', type: 'save_page', saveAs: 'Archive/page.html' }] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: defaultKindWithSaveAs } as WorkflowDocument).steps[0]).toBe(
      'Save the current page as "Archive/page.html".',
    )
    const defaultKindWithoutSaveAs = [{ id: 's1', type: 'save_page' }] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: defaultKindWithoutSaveAs } as WorkflowDocument).steps[0]).toBe(
      'Save the current page.',
    )
  })

  test('a compare sentence says what is watched and how items are identified (add-watch-workflows task 1.3)', () => {
    const extract: WorkflowStep = {
      id: 's1',
      type: 'extract',
      set: 'rows',
      target: { locators: ['css=tbody tr'], within: { role: 'table', containsText: 'Inbox' } },
      expect: {},
    }
    const base = [extract] as WorkflowStep[]

    // Whole text (no key) — the "Valid Watch without a key" scenario: the
    // plain-language view says what is watched.
    const noKey = [{ id: 's2', type: 'compare', source: 'rows' }] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: [...base, ...noKey] } as WorkflowDocument).steps[1]).toBe(
      'Report new items in the table that contains "Inbox", recognising each item by its whole text.',
    )

    // A key naming the item fields.
    const keyed = [
      { id: 's2', type: 'compare', source: 'rows', key: ['orderNumber'] },
    ] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: [...base, ...keyed] } as WorkflowDocument).steps[1]).toBe(
      'Report new items in the table that contains "Inbox", recognising each item by its "orderNumber" field.',
    )

    // Two key fields, removals, and an allowed empty list.
    const full = [
      {
        id: 's2',
        type: 'compare',
        source: 'rows',
        key: ['orderNumber', 'subject'],
        report: 'new_and_removed',
        allowEmpty: true,
      },
    ] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: [...base, ...full] } as WorkflowDocument).steps[1]).toBe(
      'Report new and removed items in the table that contains "Inbox", recognising each item by its "orderNumber" and "subject" fields. An empty list is allowed.',
    )

    // A list container reads the same way, under its own noun.
    const listExtract = {
      ...extract,
      target: { locators: ['css=li'], within: { role: 'list', containsText: 'Announcements' } },
    } as WorkflowStep
    const listCompare = [{ id: 's2', type: 'compare', source: 'rows' }] as WorkflowStep[]
    expect(
      renderWorkflow({ ...allTypesDoc, steps: [listExtract, ...listCompare] } as WorkflowDocument).steps[1],
    ).toBe('Report new items in the list that contains "Announcements", recognising each item by its whole text.')
  })

  test('a compare whose source does not resolve falls back to the named variable', () => {
    const steps = [{ id: 's1', type: 'compare', source: 'rows', key: ['orderNumber'] }] as WorkflowStep[]
    const rendered = renderWorkflow({ ...allTypesDoc, steps } as WorkflowDocument)
    expect(rendered.steps[0]).toBe(
      'Report new items in the saved list "rows", recognising each item by its "orderNumber" field.',
    )
  })

  test('an email notice with includeChanges says the changed lines pass through our server (add-watch-workflows task 1.3)', () => {
    const steps = [
      { id: 's1', type: 'output', kind: 'email_notice', to: 'owner', subject: 'New items', includeChanges: true },
    ] as WorkflowStep[]
    const rendered = renderWorkflow({ ...allTypesDoc, steps } as WorkflowDocument)
    expect(rendered.steps[0]).toBe(
      'Notify you by email with the subject "New items" — the changed lines pass through our server on their way to your email address.',
    )

    const plain = [{ id: 's1', type: 'output', kind: 'email_notice', to: 'owner', includeChanges: true }] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: plain } as WorkflowDocument).steps[0]).toBe(
      'Notify you by email — the changed lines pass through our server on their way to your email address.',
    )

    // Next to an attachment, one clause covers both.
    const download: WorkflowStep = {
      id: 's1',
      type: 'download',
      effect: 'read',
      target: { locators: ['role=link[name=Download PDF]'] },
      saveAs: 'Statements/statement.pdf',
      expect: {},
    }
    const both = [
      download,
      { id: 's2', type: 'output', kind: 'email_notice', to: 'owner', attach: 's1', includeChanges: true },
    ] as WorkflowStep[]
    expect(renderWorkflow({ ...allTypesDoc, steps: both } as WorkflowDocument).steps[1]).toBe(
      'Email you the file from step "s1" — the file and the changed lines pass through our server on their way to your email address.',
    )
  })

  test('a watch summary says it watches, not fetches', () => {
    const watchDoc = { ...allTypesDoc, kind: 'watch' } as WorkflowDocument
    expect(renderWorkflow(watchDoc).summary).toContain('watches portal.supplier.example')
    expect(renderWorkflow(allTypesDoc).summary).toContain('fetches data from portal.supplier.example')
  })
})
describe('describeChange', () => {
  const doc = allTypesDoc

  const addedTypeStep: WorkflowStep = {
    id: 'sx',
    type: 'type',
    effect: 'read',
    target: { locators: ['label=Query'] },
    value: '{{month}}',
    expect: {},
  }

  test('every one of the 16 change kinds renders a non-empty sentence', () => {
    const changes: WorkflowChange[] = [
      { kind: 'site-added', host: 'reports.supplier.example' },
      { kind: 'site-removed', host: 'old.supplier.example' },
      { kind: 'step-added', id: 'sx', step: addedTypeStep, acting: true },
      { kind: 'step-removed', id: 's9' },
      { kind: 'step-moved', id: 's2', from: 1, to: 4 },
      {
        kind: 'step-changed',
        id: 's2',
        fields: [{ field: 'effect', before: 'read', after: 'write' }],
      },
      { kind: 'trigger-added' },
      { kind: 'trigger-removed' },
      {
        kind: 'trigger-changed',
        fields: [{ field: 'cron', before: '0 8 1 * *', after: '0 7 1 * *' }],
      },
      { kind: 'catch-up-changed', from: 'latest', to: 'each' },
      { kind: 'input-added', name: 'month' },
      { kind: 'input-removed', name: 'account' },
      {
        kind: 'input-changed',
        name: 'month',
        fields: [{ field: 'default', before: 'previous_month', after: 'January' }],
      },
      { kind: 'failure-added', after: { retry: 2, then: 'stop' } },
      { kind: 'failure-removed', before: { retry: 1, then: 'pause_and_notify' } },
      {
        kind: 'failure-changed',
        fields: [
          { field: 'retry', before: 1, after: 2 },
          { field: 'then', before: 'pause_and_notify', after: 'stop' },
        ],
      },
    ]
    expect(changes).toHaveLength(16)
    for (const change of changes) {
      expect(describeChange(change, doc).trim().length).toBeGreaterThan(0)
    }
  })

  test('the sentences are pinned in the renderer’s exact voice', () => {
    expect(describeChange({ kind: 'site-added', host: 'reports.supplier.example' }, doc)).toBe('It may now also open "reports.supplier.example".')
    expect(describeChange({ kind: 'site-removed', host: 'old.supplier.example' }, doc)).toBe('It no longer opens "old.supplier.example".')
    expect(describeChange({ kind: 'step-removed', id: 's9' }, doc)).toBe('It removes the step "s9".')
    expect(describeChange({ kind: 'step-moved', id: 's2', from: 1, to: 4 }, doc)).toBe('Step 2 moves from position 2 to position 5.')
    expect(describeChange({ kind: 'step-moved', id: 's2', from: 2, to: 2 }, doc)).toBe('Step 2 stays in place while the steps around it move.')
    expect(
      describeChange(
        {
          kind: 'step-changed',
          id: 's2',
          fields: [{ field: 'effect', before: 'read', after: 'write' }],
        },
        doc,
      ),
    ).toBe('Step 2 changes: it now writes to the page.')
    expect(describeChange({ kind: 'trigger-added' }, doc)).toBe('It now runs on a schedule (cron "0 8 1 * *", Europe/Berlin).')
    expect(describeChange({ kind: 'trigger-removed' }, doc)).toBe('It no longer runs on a schedule — it runs only when you start it.')
    expect(
      describeChange(
        {
          kind: 'trigger-changed',
          fields: [{ field: 'cron', before: '0 8 1 * *', after: '0 7 1 * *' }],
        },
        doc,
      ),
    ).toBe('The schedule changes: its schedule changes from cron "0 8 1 * *" to cron "0 7 1 * *".')
    expect(describeChange({ kind: 'catch-up-changed', from: 'latest', to: 'each' }, doc)).toBe('If your computer was off, each missed run is fetched.')
    expect(describeChange({ kind: 'catch-up-changed', from: 'each', to: 'latest' }, doc)).toBe('If your computer was off, it now runs once when you return.')
    expect(describeChange({ kind: 'input-added', name: 'month' }, doc)).toBe('It now asks you for the month.')
    expect(describeChange({ kind: 'input-removed', name: 'account' }, doc)).toBe('It no longer asks you for the "account" value.')
    expect(
      describeChange(
        {
          kind: 'input-changed',
          name: 'month',
          fields: [{ field: 'default', before: 'previous_month', after: 'January' }],
        },
        doc,
      ),
    ).toBe('The "month" input changes: its suggested value changes from "previous_month" to "January".')
    expect(describeChange({ kind: 'failure-added', after: { retry: 2, then: 'stop' } }, doc)).toBe('When a run fails, it now retries up to 2 times and then stops.')
    expect(describeChange({ kind: 'failure-removed', before: { retry: 1, then: 'pause_and_notify' } }, doc)).toBe('It no longer declares what happens when a run fails.')
    expect(
      describeChange(
        {
          kind: 'failure-changed',
          fields: [
            { field: 'retry', before: 1, after: 2 },
            { field: 'then', before: 'pause_and_notify', after: 'stop' },
          ],
        },
        doc,
      ),
    ).toBe('When a run fails: its retry count changes from 1 to 2; it then stops instead of pauses and notifies you.')
  })

  test('a locator change is summarised as one sentence, whatever the list size (design risk note)', () => {
    // allTypesDoc: s3 is the third step. Two locators differ — still one sentence.
    const sentence = describeChange(
      {
        kind: 'step-changed',
        id: 's3',
        fields: [
          {
            field: 'locators',
            before: ['role=combobox[name=Month]', 'label=Month'],
            after: ['label=Month pick', 'role=combobox[name=Month]', 'css=#month'],
          },
        ],
      },
      doc,
    )
    expect(sentence).toBe('The way step 3 finds its target changed.')
  })

  test('multiple changed fields join with "; "', () => {
    const sentence = describeChange(
      {
        kind: 'input-changed',
        name: 'month',
        fields: [
          { field: 'default', before: 'previous_month', after: 'January' },
          { field: 'required', after: true },
        ],
      },
      doc,
    )
    expect(sentence).toBe('The "month" input changes: its suggested value changes from "previous_month" to "January"; it can no longer be left empty.')
  })

  test('placeholder phrasing flows through change sentences', () => {
    // An added step sentence embeds the rendered step: {{month}} → "the month you pick".
    const added = describeChange({ kind: 'step-added', id: 'sx', step: addedTypeStep, acting: true }, doc)
    expect(added).toBe('It adds a step: Type "the month you pick" into the field labelled "Query".')
    // Same flow inside a step-changed field sentence.
    const changed = describeChange(
      {
        kind: 'step-changed',
        id: 's3',
        fields: [{ field: 'value', before: 'x', after: '{{month}}' }],
      },
      doc,
    )
    expect(changed).toBe('Step 3 changes: its value changes from "x" to "the month you pick".')
  })
})

describe('describeChange', () => {
  const doc = allTypesDoc

  const addedTypeStep: WorkflowStep = {
    id: 'sx',
    type: 'type',
    effect: 'read',
    target: { locators: ['label=Query'] },
    value: '{{month}}',
    expect: {},
  }

  test('every one of the 16 change kinds renders a non-empty sentence', () => {
    const changes: WorkflowChange[] = [
      { kind: 'site-added', host: 'reports.supplier.example' },
      { kind: 'site-removed', host: 'old.supplier.example' },
      { kind: 'step-added', id: 'sx', step: addedTypeStep, acting: true },
      { kind: 'step-removed', id: 's9' },
      { kind: 'step-moved', id: 's2', from: 1, to: 4 },
      {
        kind: 'step-changed',
        id: 's2',
        fields: [{ field: 'effect', before: 'read', after: 'write' }],
      },
      { kind: 'trigger-added' },
      { kind: 'trigger-removed' },
      {
        kind: 'trigger-changed',
        fields: [{ field: 'cron', before: '0 8 1 * *', after: '0 7 1 * *' }],
      },
      { kind: 'catch-up-changed', from: 'latest', to: 'each' },
      { kind: 'input-added', name: 'month' },
      { kind: 'input-removed', name: 'account' },
      {
        kind: 'input-changed',
        name: 'month',
        fields: [{ field: 'default', before: 'previous_month', after: 'January' }],
      },
      { kind: 'failure-added', after: { retry: 2, then: 'stop' } },
      { kind: 'failure-removed', before: { retry: 1, then: 'pause_and_notify' } },
      {
        kind: 'failure-changed',
        fields: [
          { field: 'retry', before: 1, after: 2 },
          { field: 'then', before: 'pause_and_notify', after: 'stop' },
        ],
      },
    ]
    expect(changes).toHaveLength(16)
    for (const change of changes) {
      expect(describeChange(change, doc).trim().length).toBeGreaterThan(0)
    }
  })

  test('the sentences are pinned in the renderer’s exact voice', () => {
    expect(describeChange({ kind: 'site-added', host: 'reports.supplier.example' }, doc)).toBe('It may now also open "reports.supplier.example".')
    expect(describeChange({ kind: 'site-removed', host: 'old.supplier.example' }, doc)).toBe('It no longer opens "old.supplier.example".')
    expect(describeChange({ kind: 'step-removed', id: 's9' }, doc)).toBe('It removes the step "s9".')
    expect(describeChange({ kind: 'step-moved', id: 's2', from: 1, to: 4 }, doc)).toBe('Step 2 moves from position 2 to position 5.')
    expect(describeChange({ kind: 'step-moved', id: 's2', from: 2, to: 2 }, doc)).toBe('Step 2 stays in place while the steps around it move.')
    expect(
      describeChange(
        {
          kind: 'step-changed',
          id: 's2',
          fields: [{ field: 'effect', before: 'read', after: 'write' }],
        },
        doc,
      ),
    ).toBe('Step 2 changes: it now writes to the page.')
    expect(describeChange({ kind: 'trigger-added' }, doc)).toBe('It now runs on a schedule (cron "0 8 1 * *", Europe/Berlin).')
    expect(describeChange({ kind: 'trigger-removed' }, doc)).toBe('It no longer runs on a schedule — it runs only when you start it.')
    expect(
      describeChange(
        {
          kind: 'trigger-changed',
          fields: [{ field: 'cron', before: '0 8 1 * *', after: '0 7 1 * *' }],
        },
        doc,
      ),
    ).toBe('The schedule changes: its schedule changes from cron "0 8 1 * *" to cron "0 7 1 * *".')
    expect(describeChange({ kind: 'catch-up-changed', from: 'latest', to: 'each' }, doc)).toBe('If your computer was off, each missed run is fetched.')
    expect(describeChange({ kind: 'catch-up-changed', from: 'each', to: 'latest' }, doc)).toBe('If your computer was off, it now runs once when you return.')
    expect(describeChange({ kind: 'input-added', name: 'month' }, doc)).toBe('It now asks you for the month.')
    expect(describeChange({ kind: 'input-removed', name: 'account' }, doc)).toBe('It no longer asks you for the "account" value.')
    expect(
      describeChange(
        {
          kind: 'input-changed',
          name: 'month',
          fields: [{ field: 'default', before: 'previous_month', after: 'January' }],
        },
        doc,
      ),
    ).toBe('The "month" input changes: its suggested value changes from "previous_month" to "January".')
    expect(describeChange({ kind: 'failure-added', after: { retry: 2, then: 'stop' } }, doc)).toBe('When a run fails, it now retries up to 2 times and then stops.')
    expect(describeChange({ kind: 'failure-removed', before: { retry: 1, then: 'pause_and_notify' } }, doc)).toBe('It no longer declares what happens when a run fails.')
    expect(
      describeChange(
        {
          kind: 'failure-changed',
          fields: [
            { field: 'retry', before: 1, after: 2 },
            { field: 'then', before: 'pause_and_notify', after: 'stop' },
          ],
        },
        doc,
      ),
    ).toBe('When a run fails: its retry count changes from 1 to 2; it then stops instead of pauses and notifies you.')
  })

  test('a locator change is summarised as one sentence, whatever the list size (design risk note)', () => {
    // allTypesDoc: s3 is the third step. Two locators differ — still one sentence.
    const sentence = describeChange(
      {
        kind: 'step-changed',
        id: 's3',
        fields: [
          {
            field: 'locators',
            before: ['role=combobox[name=Month]', 'label=Month'],
            after: ['label=Month pick', 'role=combobox[name=Month]', 'css=#month'],
          },
        ],
      },
      doc,
    )
    expect(sentence).toBe('The way step 3 finds its target changed.')
  })

  test('multiple changed fields join with "; "', () => {
    const sentence = describeChange(
      {
        kind: 'input-changed',
        name: 'month',
        fields: [
          { field: 'default', before: 'previous_month', after: 'January' },
          { field: 'required', after: true },
        ],
      },
      doc,
    )
    expect(sentence).toBe('The "month" input changes: its suggested value changes from "previous_month" to "January"; it can no longer be left empty.')
  })

  test('placeholder phrasing flows through change sentences', () => {
    // An added step sentence embeds the rendered step: {{month}} → "the month you pick".
    const added = describeChange({ kind: 'step-added', id: 'sx', step: addedTypeStep, acting: true }, doc)
    expect(added).toBe('It adds a step: Type "the month you pick" into the field labelled "Query".')
    // Same flow inside a step-changed field sentence.
    const changed = describeChange(
      {
        kind: 'step-changed',
        id: 's3',
        fields: [{ field: 'value', before: 'x', after: '{{month}}' }],
      },
      doc,
    )
    expect(changed).toBe('Step 3 changes: its value changes from "x" to "the month you pick".')
  })
})


describe('describeChange: watch sentences (add-watch-workflows task 1.3)', () => {
  const doc = allTypesDoc

  test('a baseline reset renders the pinned approval-screen sentence', () => {
    expect(describeChange({ kind: 'baseline-reset' }, doc)).toBe('The next check starts a new baseline.')
  })

  test('a newly declared includeChanges discloses the server pass-through', () => {
    const added = describeChange(
      {
        kind: 'step-changed',
        id: 's15',
        fields: [{ field: 'includeChanges', before: undefined, after: true }],
      },
      doc,
    )
    expect(added).toBe(
      'Step 15 changes: it now includes the changed lines in the notice email — the changed lines pass through our server.',
    )
    const removed = describeChange(
      {
        kind: 'step-changed',
        id: 's15',
        fields: [{ field: 'includeChanges', before: true, after: false }],
      },
      doc,
    )
    expect(removed).toBe('Step 15 changes: it no longer includes the changed lines in the notice email.')
  })

  test('compare field changes keep their raw sentences next to the baseline reset', () => {
    const sentence = describeChange(
      {
        kind: 'step-changed',
        id: 's14',
        fields: [{ field: 'source', before: 'rows', after: 'rows2' }],
      },
      doc,
    )
    expect(sentence).toBe('Step 14 changes: source changes from "rows" to "rows2".')
  })
})

describe('standing answers on the rendered view (task 1.1 of add-readiness-check)', () => {
  const casesDoc: WorkflowDocument = {
    id: 'wf_cases',
    schema: SCHEMA_VERSION,
    version: 1,
    name: 'Monthly statement',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
      {
        id: 's2',
        type: 'download',
        effect: 'read',
        target: { locators: ['role=link[name=Download PDF]'] },
        expect: {},
      },
    ],
    cases: { item: 's2', nothingFound: 'succeed_empty', several: 'ask' },
  }

  test('the two answers appear as plain sentences, in question order', () => {
    expect(renderWorkflow(casesDoc).answers).toEqual([
      'If nothing is found: finish without a file',
      'If several match: pause and ask me',
    ])
  })

  test('stop answers read as stopping the run', () => {
    const doc = { ...casesDoc, cases: { item: 's2', nothingFound: 'stop', several: 'stop' } } as WorkflowDocument
    expect(renderWorkflow(doc).answers).toEqual([
      'If nothing is found: stop the run',
      'If several match: stop the run',
    ])
  })

  test('a partial declaration renders only the answer it carries', () => {
    const doc = { ...casesDoc, cases: { nothingFound: 'ask' } } as WorkflowDocument
    expect(renderWorkflow(doc).answers).toEqual(['If nothing is found: ask me'])
  })

  test('a document without cases renders no answers', () => {
    const doc = { ...casesDoc, cases: undefined } as WorkflowDocument
    expect(renderWorkflow(doc).answers).toEqual([])
  })
})

describe('describeChange: standing answers (task 1.1 of add-readiness-check)', () => {
  const doc: WorkflowDocument = {
    id: 'wf_cases',
    schema: SCHEMA_VERSION,
    version: 2,
    name: 'Monthly statement',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://portal.supplier.example/', expect: {} },
      {
        id: 's2',
        type: 'download',
        effect: 'read',
        target: { locators: ['role=link[name=Download PDF]'] },
        expect: {},
      },
    ],
    cases: { item: 's2', nothingFound: 'succeed_empty', several: 'ask' },
  }

  test('cases-added states the item step and both answers', () => {
    expect(
      describeChange(
        { kind: 'cases-added', after: { item: 's2', nothingFound: 'succeed_empty', several: 'ask' } },
        doc,
      ),
    ).toBe(
      'It now declares its standing answers: it picks the item at step 2, when nothing is found it now finishes without a file, when several match it now pauses and asks me.',
    )
  })

  test('cases-added with a partial declaration states only what it carries', () => {
    expect(describeChange({ kind: 'cases-added', after: { nothingFound: 'ask' } }, doc)).toBe(
      'It now declares its standing answers: when nothing is found it now asks me.',
    )
    expect(describeChange({ kind: 'cases-added', after: {} }, doc)).toBe('It now declares its standing answers.')
  })

  test('cases-removed says the workflow no longer declares its answers', () => {
    expect(
      describeChange({ kind: 'cases-removed', before: { item: 's2', nothingFound: 'stop', several: 'stop' } }, doc),
    ).toBe('It no longer declares what to do when nothing is found or when several match.')
  })

  test('cases-changed pins each field sentence in the diff voice', () => {
    expect(
      describeChange(
        {
          kind: 'cases-changed',
          fields: [{ field: 'item', before: 's1', after: 's2' }],
        },
        doc,
      ),
    ).toBe('The standing answers change: the item step moves from step 1 to step 2.')
    expect(
      describeChange(
        {
          kind: 'cases-changed',
          fields: [{ field: 'nothingFound', before: 'ask', after: 'succeed_empty' }],
        },
        doc,
      ),
    ).toBe('The standing answers change: when nothing is found it now finishes without a file instead of asks me.')
    expect(
      describeChange(
        {
          kind: 'cases-changed',
          fields: [{ field: 'several', before: 'stop', after: 'ask' }],
        },
        doc,
      ),
    ).toBe('The standing answers change: when several match it now pauses and asks me instead of stops the run.')
  })

  test('a removed answer is stated as no longer declaring it', () => {
    expect(
      describeChange(
        {
          kind: 'cases-changed',
          fields: [{ field: 'several', before: 'ask', after: undefined }],
        },
        doc,
      ),
    ).toBe('The standing answers change: when several match it no longer pauses and asks me.')
  })

  test('multiple changed fields join with "; "', () => {
    expect(
      describeChange(
        {
          kind: 'cases-changed',
          fields: [
            { field: 'nothingFound', before: 'stop', after: 'succeed_empty' },
            { field: 'several', before: 'ask', after: 'stop' },
          ],
        },
        doc,
      ),
    ).toBe(
      'The standing answers change: when nothing is found it now finishes without a file instead of stops the run; when several match it now stops the run instead of pauses and asks me.',
    )
  })
})
