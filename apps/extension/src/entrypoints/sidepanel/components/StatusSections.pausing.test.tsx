// @vitest-environment jsdom
/**
 * "Pausing until … / Go on now" on the running run's card (add-nested-repeats-pauses-and-live-rows, 5.3).
 * Harness copied from StatusSections.stop.test.tsx. Originally: the per-run Stop (add-waiting-run-stop, task 2.2):
 * the two-click inline confirm (design decision 4 — Stop → Confirm stop /
 * Keep, no modal) on the waiting and queued rows of StatusSections and on
 * each run inside a sign-in request (SignInRequestsSection), and the row
 * disappearing after the stop — the section is snapshot-driven, so the
 * disappearance is the parent re-rendering with the refreshed snapshot the
 * background produces (the host tests pin that the stopped run left the
 * stores).
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { RunState } from '@bwa/interpreter'
import type { StatusSnapshot } from '../../../lib/protocol'
import { StatusSections } from './StatusSections'

const NOW = new Date('2026-03-01T12:00:00.000Z')

function waitingRun(runId: string, workflowId: string, status: RunState['status'] = 'sign-in-requested'): RunState {
  return {
    runId,
    workflowId,
    occurrence: null,
    trigger: 'on-demand',
    status,
    stepIndex: 1,
    vars: {},
    resolvedInputs: {},
    restartCount: 0,
    startedAtDueRef: `${workflowId}@on-demand:2026-03-01T11:00:00.000Z`,
    log: [],
    waiting: { reason: status === 'ask-human' ? 'question' : 'sign-in', stepId: 's1', sinceIso: '2026-03-01T11:00:00.000Z' },
  }
}

function portalWorkflow(id: string, name: string): StatusSnapshot['workflows'][number] {
  return {
    id,
    name,
    activeVersion: 1,
    versions: [
      {
        version: 1,
        importedAt: '2026-02-01T09:00:00.000Z',
        approved: true,
        requestedOrigins: ['*://*.portal.supplier.example/*'],
        requestedOptionalPermissions: [],
        scheduled: false,
        active: true,
      },
    ],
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

/* ------------------------------------------------------------------ */
/* Tiny render harness (no testing-library dependency)                 */
/* ------------------------------------------------------------------ */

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

/** The buttons whose text matches, in document order. */
function buttonsWith(text: string): HTMLButtonElement[] {
  return [...container.querySelectorAll('button')].filter((button) => button.textContent?.trim() === text) as HTMLButtonElement[]
}

function click(button: HTMLButtonElement): void {
  act(() => {
    button.click()
  })
}

function textOf(scope: Element): string {
  return scope.textContent ?? ''
}

describe('StatusSections pausing run', () => {
  function pausingRun(until: string): RunState {
    const run = waitingRun('run-pause', 'wf-portal', 'running')
    return { ...run, waiting: undefined, pause: { key: 'page:3', until, seconds: 1_209_600 }, progress: { loopStepId: 'each', done: Array.from({ length: 87 }, (_, i) => String(i)), aside: [], leftOut: [], skipped: 0, tried: 87, failed: 0, failStreak: 0, pageUrls: [] } }
  }

  test('says when it goes on and how far it got, and "Go on now" and Stop are offered', () => {
    const until = new Date(Date.now() + 14 * 86_400_000).toISOString()
    let wentOn = 0
    const stopped: string[] = []
    const snapshot = baseSnapshot({ workflows: [portalWorkflow('wf-portal', 'Portal statements')], activeRun: pausingRun(until) })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={(id) => stopped.push(id)} onGoOnNow={() => void (wentOn += 1)} />)
    const text = textOf(container.querySelector('[data-testid="pausing"]') as Element)
    expect(text).toContain('Pausing until')
    expect(text).toContain('87 items done')
    click(buttonsWith('Go on now')[0] as HTMLButtonElement)
    expect(wentOn).toBe(1)
    expect(buttonsWith('Stop')).toHaveLength(1)
  })

  test('a pause that is over shows no pause line', () => {
    const snapshot = baseSnapshot({ workflows: [portalWorkflow('wf-portal', 'Portal statements')], activeRun: pausingRun(new Date(Date.now() - 1000).toISOString()) })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={() => undefined} onGoOnNow={() => undefined} />)
    expect(container.querySelector('[data-testid="pausing"]')).toBeNull()
  })
})
