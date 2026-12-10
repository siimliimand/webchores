// @vitest-environment jsdom
/**
 * Component tests for the StatusSections repair row (add-repair-flow task
 * 3.5): a page-changed wait renders with the "page changed" chip, the
 * classified kind's plain-language line (the watch wording included) and a
 * Repair action beside the standing Stop action. Without the callback
 * (the STORE_THIN build) the button hides and the row keeps Stop.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { RunState } from '@bwa/interpreter'
import type { StatusSnapshot } from '../../../lib/protocol'
import { StatusSections } from './StatusSections'

const NOW = new Date('2026-03-01T12:00:00.000Z')

function pageChangedRun(runId: string, workflowId: string, kind: 'not-found' | 'ambiguous' | 'list-missing'): RunState {
  return {
    runId,
    workflowId,
    occurrence: null,
    trigger: 'on-demand',
    status: 'ask-human',
    stepIndex: 2,
    vars: {},
    resolvedInputs: {},
    restartCount: 0,
    startedAtDueRef: `${workflowId}@on-demand:2026-03-01T11:00:00.000Z`,
    log: [],
    waiting: { reason: 'page-changed', stepId: 's3', sinceIso: '2026-03-01T11:00:00.000Z', message: 'No locator matched an element.' },
    failure: { code: 'LOCATOR_MISS', stepId: 's3', message: 'No locator matched an element.', pageChanged: kind },
  }
}

function baseSnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    workflows: [],
    activeRun: null,
    signInRequests: [],
    waitingRuns: [],
    queuedRuns: [],
    held: false,
    lastRunPerWorkflow: {},
    awaySummary: null,
    badge: { text: null, color: null, title: null },
    ...overrides,
  }
}

let container: HTMLElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

function render(ui: React.ReactElement): void {
  act(() => {
    root.render(ui)
  })
}

function buttonsWith(text: string): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === text) as HTMLButtonElement[]
}

describe('StatusSections repair rows (add-repair-flow task 3.5)', () => {
  test('a page-changed wait renders the chip, the kind line and Repair beside Stop; the click navigates', () => {
    const repaired: Array<{ workflowId: string; runId: string }> = []
    const snapshot = baseSnapshot({
      workflows: [
        {
          id: 'wf-portal',
          name: 'Portal statements',
          activeVersion: 1,
          versions: [
            { version: 1, importedAt: '2026-02-01T09:00:00.000Z', approved: true, requestedOrigins: [], requestedOptionalPermissions: [], scheduled: false, active: true },
          ],
        },
      ],
      waitingRuns: [pageChangedRun('run-1', 'wf-portal', 'not-found')],
    })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={() => undefined} onRepair={(workflowId, runId) => repaired.push({ workflowId, runId })} />)

    expect(container.textContent).toContain('page changed')
    expect(container.textContent).toContain('Portal statements')
    expect(container.textContent).toContain('No locator matched an element.')
    expect(container.textContent).toContain('The page changed: the target is gone from the page.')
    expect(container.textContent).toContain('Step s3 —')
    expect(buttonsWith('Repair')).toHaveLength(1)
    expect(buttonsWith('Stop')).toHaveLength(1)
    act(() => {
      buttonsWith('Repair')[0]?.click()
    })
    expect(repaired).toEqual([{ workflowId: 'wf-portal', runId: 'run-1' }])
  })

  test('a list-missing watch wait names the watch list (task 3.6)', () => {
    const snapshot = baseSnapshot({
      workflows: [],
      waitingRuns: [pageChangedRun('run-watch', 'wf-watch', 'list-missing')],
    })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={() => undefined} onRepair={() => undefined} />)
    expect(container.textContent).toContain('The page changed: the list this watch reads is gone.')
  })

  test('without the callback (the STORE_THIN build) the Repair action hides and Stop stays', () => {
    const snapshot = baseSnapshot({
      workflows: [],
      waitingRuns: [pageChangedRun('run-1', 'wf-portal', 'not-found')],
    })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={() => undefined} />)
    expect(buttonsWith('Repair')).toHaveLength(0)
    expect(buttonsWith('Stop')).toHaveLength(1)
    expect(container.textContent).toContain('page changed')
  })
})
