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

/** Asserts `actual` is JSON-round-trippable — the host persists states verbatim. */
export function expectJsonRoundTrip<T>(actual: T): T {
  const restored = JSON.parse(JSON.stringify(actual)) as T
  expect(restored).toEqual(actual)
  return restored
}

export const RESOLVED_INPUTS = { month_input: '2026-02' }
