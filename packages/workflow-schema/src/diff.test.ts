import { describe, expect, test } from 'vitest'
import { diffWorkflows, isWarningChange, type WorkflowChange } from './diff'
import { SCHEMA_VERSION, type WorkflowDocument, type WorkflowStep } from './schema'

/**
 * Diff cases (tasks 1.2-1.4 of add-version-history-and-diff). Every fixture is
 * built from one small base document so each test states exactly which single
 * aspect changed; assertions are exact records.
 */

const step = {
  navigate: (id: string, url: string): WorkflowStep => ({ id, type: 'navigate', url, expect: {} }),
  click: (id: string, locators: string[], effect: 'read' | 'write' = 'read'): WorkflowStep => ({
    id,
    type: 'click',
    effect,
    target: { locators },
    expect: {},
  }),
  extract: (id: string, locators: string[]): WorkflowStep => ({
    id,
    type: 'extract',
    target: { locators },
    expect: {},
  }),
}

const S1 = (): WorkflowStep => step.navigate('s1', 'https://portal.supplier.example/')
const S2 = (effect: 'read' | 'write' = 'read'): WorkflowStep =>
  step.click('s2', ['role=button[name=Search]'], effect)
const S3 = (): WorkflowStep => step.extract('s3', ['css=#total'])

const baseDoc = (overrides: Partial<WorkflowDocument> = {}): WorkflowDocument => ({
  id: 'wf_diff',
  schema: SCHEMA_VERSION,
  version: 1,
  name: 'Monthly statement',
  kind: 'fetch',
  trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC' },
  permissions: { domains: ['portal.supplier.example'], writes: false },
  inputs: {},
  steps: [S1(), S2(), S3()],
  onFailure: { retry: 1, then: 'pause_and_notify' },
  ...overrides,
})

function firstChange(changes: WorkflowChange[]): WorkflowChange {
  const first = changes[0]
  if (first === undefined) throw new Error('expected at least one change')
  return first
}

describe('diffWorkflows', () => {
  test('identical documents apart from the version number produce an empty list (spec)', () => {
    const a = baseDoc()
    const b = { ...baseDoc(), version: 3 }
    expect(diffWorkflows(a, b)).toEqual([])
  })

  test('identity and authoring metadata are ignored', () => {
    const a = baseDoc({ idempotencyKey: 'statement:{{month}}' })
    const b = { ...baseDoc(), id: 'wf_other', name: 'Renamed', idempotencyKey: 'other:{{month}}' }
    expect(diffWorkflows(a, b)).toEqual([])
  })

  test('a locator-only change is exactly one step-changed naming the step and its target', () => {
    const a = baseDoc()
    const b = baseDoc({
      steps: [S1(), step.click('s2', ['role=button[name=Open menu]', 'css=#search']), S3()],
    })
    const changes = diffWorkflows(a, b)
    expect(changes).toHaveLength(1)
    expect(firstChange(changes)).toEqual({
      kind: 'step-changed',
      id: 's2',
      fields: [
        {
          field: 'locators',
          before: ['role=button[name=Search]'],
          after: ['role=button[name=Open menu]', 'css=#search'],
        },
      ],
    })
  })

  test('an effect change is a step-changed with the effect field, and a warning', () => {
    const a = baseDoc()
    const b = baseDoc({ steps: [S1(), S2('write'), S3()] })
    const changes = diffWorkflows(a, b)
    expect(changes).toHaveLength(1)
    expect(firstChange(changes)).toEqual({
      kind: 'step-changed',
      id: 's2',
      fields: [{ field: 'effect', before: 'read', after: 'write' }],
    })
    expect(isWarningChange(firstChange(changes))).toBe(true)
  })

  test('only site additions and effect changes are warnings (design decision 3)', () => {
    expect(isWarningChange({ kind: 'site-added', host: 'x.example' })).toBe(true)
    expect(
      isWarningChange({
        kind: 'step-changed',
        id: 's',
        fields: [{ field: 'effect', after: 'write' }],
      }),
    ).toBe(true)
    expect(isWarningChange({ kind: 'site-removed', host: 'x.example' })).toBe(false)
    expect(isWarningChange({ kind: 'step-added', id: 's', step: S2(), acting: true })).toBe(false)
    expect(
      isWarningChange({
        kind: 'trigger-changed',
        fields: [{ field: 'cron', before: 'a b c d e', after: 'f g h i j' }],
      }),
    ).toBe(false)
    expect(
      isWarningChange({
        kind: 'step-changed',
        id: 's',
        fields: [{ field: 'value', before: 'a', after: 'b' }],
      }),
    ).toBe(false)
  })

  test('a site addition is a warning and leads the ordered output (spec)', () => {
    const a = baseDoc()
    const b = baseDoc({
      permissions: {
        domains: ['portal.supplier.example', 'reports.supplier.example'],
        writes: false,
      },
      steps: [S1(), S2('write'), S3()],
    })
    const changes = diffWorkflows(a, b)
    expect(changes[0]).toEqual({ kind: 'site-added', host: 'reports.supplier.example' })
    expect(isWarningChange(firstChange(changes))).toBe(true)
  })

  test('a removed site is reported', () => {
    const a = baseDoc({
      permissions: { domains: ['portal.supplier.example', 'old.supplier.example'], writes: false },
    })
    expect(diffWorkflows(a, baseDoc())).toEqual([
      { kind: 'site-removed', host: 'old.supplier.example' },
    ])
  })

  test('a step id rename reads as one step removed plus one step added (spec)', () => {
    const a = baseDoc()
    const b = baseDoc({
      steps: [S1(), step.click('s2-renamed', ['role=button[name=Search]']), S3()],
    })
    const changes = diffWorkflows(a, b)
    expect(changes.map((change) => change.kind).sort()).toEqual(['step-added', 'step-removed'])
    expect(changes).toContainEqual({ kind: 'step-removed', id: 's2' })
    const added = changes.find((change) => change.kind === 'step-added')
    expect(added).toMatchObject({ kind: 'step-added', id: 's2-renamed', acting: true })
  })

  test('a same-id type change is reported as the type field', () => {
    const a = baseDoc()
    const b = baseDoc({ steps: [S1(), S2(), { id: 's3', type: 'assert', expect: {} }] })
    expect(diffWorkflows(a, b)).toEqual([
      {
        kind: 'step-changed',
        id: 's3',
        fields: [
          { field: 'type', before: 'extract', after: 'assert' },
          { field: 'target', before: { locators: ['css=#total'] }, after: undefined },
        ],
      },
    ])
  })

  test('reordering steps reports step-moved with 0-based a/b indexes', () => {
    const a = baseDoc()
    const b = baseDoc({ steps: [S1(), S3(), S2()] })
    // The LCS keeps [s1, s2]: s3 was dropped from it, so s3 is the step that
    // moved (it jumped in front of s2); s2 keeps its place among kept steps.
    expect(diffWorkflows(a, b)).toEqual([{ kind: 'step-moved', id: 's3', from: 2, to: 1 }])
  })

  test('a full reverse reports every displaced step', () => {
    const a = baseDoc()
    const b = baseDoc({ steps: [S3(), S2(), S1()] })
    // The LCS keeps only [s1]: s2 and s3 are dropped from it and reported as
    // moved. s2 keeps the absolute index 1 but its neighbours swapped, so it
    // is genuinely displaced; s1 stays in place relative to the kept steps
    // (it is merely pushed along) and is NOT reported.
    expect(diffWorkflows(a, b)).toEqual([
      { kind: 'step-moved', id: 's2', from: 1, to: 1 },
      { kind: 'step-moved', id: 's3', from: 2, to: 0 },
    ])
  })

  test('inserting a step does not report the shifted steps as moved', () => {
    const a = baseDoc()
    const s0 = step.navigate('s0', 'https://portal.supplier.example/start')
    const b = baseDoc({ steps: [s0, S1(), S2(), S3()] })
    // Only the new step appears; s1-s3 keep their relative order among kept steps.
    expect(diffWorkflows(a, b)).toEqual([
      { kind: 'step-added', id: 's0', step: s0, acting: false },
    ])
  })

  test('a cron change is exactly one trigger-changed', () => {
    const a = baseDoc()
    const b = baseDoc({ trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' } })
    expect(diffWorkflows(a, b)).toEqual([
      {
        kind: 'trigger-changed',
        fields: [{ field: 'cron', before: '0 8 1 * *', after: '0 9 1 * *' }],
      },
    ])
  })

  test('an earlyCheck flip is a trigger-changed field', () => {
    const a = baseDoc()
    const b = baseDoc({
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', earlyCheck: false },
    })
    expect(diffWorkflows(a, b)).toEqual([
      {
        kind: 'trigger-changed',
        fields: [{ field: 'earlyCheck', before: undefined, after: false }],
      },
    ])
  })

  test('a trigger appearing or disappearing is one trigger-added / trigger-removed', () => {
    const scheduled = baseDoc()
    const onDemand = baseDoc({ trigger: undefined })
    expect(diffWorkflows(onDemand, scheduled)).toEqual([{ kind: 'trigger-added' }])
    expect(diffWorkflows(scheduled, onDemand)).toEqual([{ kind: 'trigger-removed' }])
  })

  test('adding a time-relative input flips the derived catch-up policy (latest → each)', () => {
    const a = baseDoc()
    const b = baseDoc({ inputs: { month: { type: 'month', default: 'previous_month' } } })
    const changes = diffWorkflows(a, b)
    expect(changes).toContainEqual({ kind: 'catch-up-changed', from: 'latest', to: 'each' })
    expect(changes).toContainEqual({ kind: 'input-added', name: 'month' })
  })

  test('an explicit catchUp change is one catch-up-changed and no trigger-changed', () => {
    const a = baseDoc()
    const b = baseDoc({
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', catchUp: 'each' },
    })
    expect(diffWorkflows(a, b)).toEqual([{ kind: 'catch-up-changed', from: 'latest', to: 'each' }])
  })

  test('input additions are reported by name', () => {
    const a = baseDoc()
    const b = baseDoc({ inputs: { account: { type: 'text', default: '4711' } } })
    expect(diffWorkflows(a, b)).toEqual([{ kind: 'input-added', name: 'account' }])
    expect(diffWorkflows(b, a)).toEqual([{ kind: 'input-removed', name: 'account' }])
  })

  test('input changes are reported per field', () => {
    const a = baseDoc({
      inputs: { account: { type: 'text', default: '4711' }, tag: { type: 'text', required: true } },
    })
    const b = baseDoc({
      inputs: {
        account: { type: 'text', default: '4712' },
        tag: { type: 'text', required: false },
      },
    })
    const changes = diffWorkflows(a, b)
    expect(changes).toContainEqual({
      kind: 'input-changed',
      name: 'account',
      fields: [{ field: 'default', before: '4711', after: '4712' }],
    })
    expect(changes).toContainEqual({
      kind: 'input-changed',
      name: 'tag',
      fields: [{ field: 'required', before: true, after: false }],
    })
  })

  test('a failure policy change is reported per field', () => {
    const a = baseDoc()
    const b = baseDoc({ onFailure: { retry: 2, then: 'stop' } })
    expect(diffWorkflows(a, b)).toEqual([
      {
        kind: 'failure-changed',
        fields: [
          { field: 'retry', before: 1, after: 2 },
          { field: 'then', before: 'pause_and_notify', after: 'stop' },
        ],
      },
    ])
  })

  test('a failure policy appearing or disappearing is one failure-added / failure-removed', () => {
    const a = baseDoc()
    const bare = baseDoc({ onFailure: undefined })
    expect(diffWorkflows(a, bare)).toEqual([
      { kind: 'failure-removed', before: { retry: 1, then: 'pause_and_notify' } },
    ])
    expect(diffWorkflows(bare, a)).toEqual([
      { kind: 'failure-added', after: { retry: 1, then: 'pause_and_notify' } },
    ])
  })

  test('changes come out in risk order (design decision 3)', () => {
    const a = baseDoc()
    const b = baseDoc({
      permissions: {
        domains: ['portal.supplier.example', 'reports.supplier.example'],
        writes: false,
      },
      trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' },
      inputs: { tag: { type: 'text', default: 'overview' } },
      steps: [S1(), S2('write'), S3(), step.click('s4', ['css=#export'])],
    })
    const changes = diffWorkflows(a, b)
    expect(changes.map((change) => change.kind)).toEqual([
      'site-added', // band 0: site added
      'step-changed', // band 1: s2, effect read → write
      'step-added', // band 2: s4, an acting (click) step
      'trigger-changed', // band 3: cron 8 → 9
      'input-added', // band 4: everything else
    ])
  })
})

describe('diffWorkflows: watch baseline reset (add-watch-workflows design decision 4)', () => {
  const tableExtract = (locators: string[] = ['css=tbody tr'], withinRole: string = 'table'): WorkflowStep => ({
    id: 's2',
    type: 'extract',
    set: 'rows',
    target: { locators, within: { role: withinRole as 'table' | 'list', containsText: 'Inbox' } },
    expect: {},
  })
  const compare = (overrides: Partial<Extract<WorkflowStep, { type: 'compare' }>> = {}): WorkflowStep => ({
    id: 's3',
    type: 'compare',
    source: 'rows',
    ...overrides,
  })
  /** `overrides` carry document fields; `steps` is explicit so a step change can never hide. */
  const watchDoc = (overrides: Partial<WorkflowDocument> = {}, steps: WorkflowStep[] = [S1(), tableExtract(), compare()]): WorkflowDocument => ({
    ...baseDoc(overrides),
    kind: 'watch',
    steps,
  })

  test('a changed compare source resets the baseline (and keeps the raw field record)', () => {
    const a = watchDoc()
    const b = watchDoc({}, [S1(), tableExtract(), compare({ source: 'rows2' })])
    const changes = diffWorkflows(a, b)
    expect(changes).toContainEqual({ kind: 'baseline-reset' })
    expect(changes).toContainEqual({
      kind: 'step-changed',
      id: 's3',
      fields: [{ field: 'source', before: 'rows', after: 'rows2' }],
    })
  })

  test('a changed key or report mode resets the baseline', () => {
    const keyed = watchDoc({}, [S1(), tableExtract(), compare({ key: ['orderNumber'] })])
    expect(diffWorkflows(keyed, watchDoc())).toContainEqual({ kind: 'baseline-reset' })

    const removals = watchDoc({}, [S1(), tableExtract(), compare({ report: 'new_and_removed' })])
    expect(diffWorkflows(removals, watchDoc())).toContainEqual({ kind: 'baseline-reset' })
  })

  test('a changed source extract target or mode resets the baseline', () => {
    const moved = watchDoc({}, [S1(), tableExtract(['css=tbody tr.data-row']), compare()])
    expect(diffWorkflows(moved, watchDoc())).toContainEqual({ kind: 'baseline-reset' })

    const relisted = watchDoc({}, [S1(), tableExtract(['css=li'], 'list'), compare()])
    expect(diffWorkflows(relisted, watchDoc())).toContainEqual({ kind: 'baseline-reset' })
  })

  test('an unrelated compare field change (allowEmpty, onFail) does NOT reset the baseline', () => {
    const emptier = watchDoc({}, [S1(), tableExtract(), compare({ allowEmpty: true })])
    const emptierChanges = diffWorkflows(watchDoc(), emptier)
    expect(emptierChanges).not.toContainEqual({ kind: 'baseline-reset' })
    expect(emptierChanges).toContainEqual({
      kind: 'step-changed',
      id: 's3',
      fields: [{ field: 'allowEmpty', before: undefined, after: true }],
    })

    const failing = watchDoc({}, [S1(), tableExtract(), { ...compare(), onFail: 'ask_human' }])
    expect(diffWorkflows(failing, watchDoc())).not.toContainEqual({ kind: 'baseline-reset' })
  })

  test('converting between fetch and watch never resets a baseline (the first check is one anyway)', () => {
    const fetchDoc = baseDoc({ steps: [S1(), S3()] })
    const watch = watchDoc()
    expect(diffWorkflows(fetchDoc, watch).filter((change) => change.kind === 'baseline-reset')).toEqual([])
    expect(diffWorkflows(watch, fetchDoc).filter((change) => change.kind === 'baseline-reset')).toEqual([])
  })

  test('a version-only change to a watch document still produces an empty list', () => {
    const steps = [S1(), tableExtract(), compare({ key: ['orderNumber'] })]
    const a = watchDoc({}, steps)
    const b = watchDoc({ version: 7 }, steps)
    expect(diffWorkflows(a, b)).toEqual([])
  })
})
