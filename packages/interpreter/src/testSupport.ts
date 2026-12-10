/**
 * Shared test fixtures: a valid workflow document (asserted through the one
 * validator so tests fail loudly on a broken fixture), a run state factory
 * and a fake-adapter factory wired to an injected clock.
 */

import { validateWorkflow, type WorkflowDocument, type WorkflowStep } from '@bwa/workflow-schema'
import { expect } from 'vitest'
import { FakeClock, FakePageAdapter, type FakePageScript } from './fakeAdapter'
import { createRunState, type RunState } from './runState'

export const SITE = 'portal.example.com'
export const LIST_URL = `https://${SITE}/list`

export function makeSteps(extra: WorkflowStep[] = []): WorkflowStep[] {
  return [
    {
      id: 'go',
      type: 'navigate',
      url: LIST_URL,
      expect: { textVisible: 'Statements', timeoutMs: 5000 },
    },
    {
      id: 'pick_month',
      type: 'transform',
      set: 'month',
      fn: 'format_date',
      args: { value: '{{month_input}}', from: 'YYYY-MM', to: 'MM/YYYY' },
    },
    ...extra,
  ]
}

/** A minimal valid fetch workflow; pass overrides to shape individual tests. */
export function makeDoc(steps?: WorkflowStep[], overrides: Partial<WorkflowDocument> = {}): WorkflowDocument {
  const doc: WorkflowDocument = {
    id: 'wf-statements',
    schema: '1.0',
    version: 1,
    name: 'Fetch statements',
    kind: 'fetch',
    permissions: { domains: [SITE], writes: false },
    inputs: { month_input: { type: 'month', required: true } },
    steps: steps ?? makeSteps(),
    ...overrides,
  }
  const validation = validateWorkflow(doc)
  if (!validation.ok) {
    throw new Error(
      `test fixture document is invalid: ${validation.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`,
    )
  }
  return doc
}

export const DUE_TIME = '2026-03-01T06:00:00.000Z'

export function makeState(overrides: Partial<RunState> = {}): RunState {
  const base = createRunState({
    runId: 'run-1',
    workflowId: 'wf-statements',
    trigger: 'scheduled',
    startedAtDueRef: '2026-03-01T06:00:00.000Z',
    occurrence: { id: 'wf-statements@2026-03-01T06:00:00.000Z', dueTimeIso: DUE_TIME },
    resolvedInputs: { month_input: '2026-02' },
  })
  return { ...base, ...overrides }
}

export function makeAdapter(pages: FakePageScript[] = []): { adapter: FakePageAdapter; clock: FakeClock } {
  const clock = new FakeClock('2026-03-01T06:00:01.000Z')
  return { adapter: new FakePageAdapter({ clock, pages }), clock }
}

/**
 * A valid WATCH workflow (add-watch-workflows): navigate → scoped extract
 * (the list/table read the compare watches) → compare. The fixture is
 * asserted through the one validator, so a shape the schema rejects fails
 * the test loudly at construction. `compareOverrides` reshapes the compare
 * step (key/report/allowEmpty/onFail), `extractOverrides` the source extract
 * (its `onFail` matters for the broken-page gates), `docOverrides` for
 * document-level fields.
 */
export function makeWatchDoc(
  compareOverrides: Partial<Extract<WorkflowStep, { type: 'compare' }>> = {},
  docOverrides: Partial<WorkflowDocument> = {},
  extractOverrides: Partial<Extract<WorkflowStep, { type: 'extract' }>> = {},
): WorkflowDocument {
  const doc: WorkflowDocument = {
    id: 'wf-watch',
    schema: '1.0',
    version: 1,
    name: 'Watch the notices',
    kind: 'watch',
    permissions: { domains: [SITE], writes: false },
    inputs: {},
    steps: [
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Notices', timeoutMs: 5000 } },
      {
        id: 'rows',
        type: 'extract',
        set: 'rows_var',
        target: { locators: ['css=ul.notices li'], within: { role: 'list', containsText: 'Notices' } },
        expect: { elementPresent: 'css=ul.notices li', timeoutMs: 5000 },
        ...extractOverrides,
      },
      { id: 'check_updates', type: 'compare', source: 'rows_var', ...compareOverrides },
    ],
    ...docOverrides,
  }
  const validation = validateWorkflow(doc)
  if (!validation.ok) {
    throw new Error(
      `test fixture document is invalid: ${validation.errors.map((e) => `${e.code}: ${e.message}`).join('; ')}`,
    )
  }
  return doc
}

/** Asserts `actual` is JSON-round-trippable — the host persists states verbatim. */
export function expectJsonRoundTrip<T>(actual: T): T {
  const restored = JSON.parse(JSON.stringify(actual)) as T
  expect(restored).toEqual(actual)
  return restored
}

export const RESOLVED_INPUTS = { month_input: '2026-02' }
