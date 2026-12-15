// @vitest-environment jsdom
/**
 * Component tests for the per-run Stop (add-waiting-run-stop, task 2.2):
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
import type { OperationResult, SignInRequestStatus, StatusSnapshot } from '../../../lib/protocol'
import { SignInRequestsSection } from './SignInRequestsSection'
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

function queueEntry(runId: string, workflowId: string): StatusSnapshot['queuedRuns'][number] {
  return {
    runId,
    workflowId,
    version: 1,
    occurrence: null,
    trigger: 'on-demand',
    resolvedInputs: {},
    enqueuedAt: '2026-03-01T11:58:00.000Z',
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

function signInRequest(overrides: Partial<SignInRequestStatus> = {}): SignInRequestStatus {
  return {
    site: 'portal.supplier.example',
    openedAt: '2026-03-01T11:40:00.000Z',
    waitingRunCount: 1,
    source: 'run',
    ...overrides,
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

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('StatusSections stop actions', () => {
  test('a waiting row and a queued row offer Stop; the first click only confirms; Keep sends nothing', async () => {
    const stopped: string[] = []
    const snapshot = baseSnapshot({
      workflows: [portalWorkflow('wf-portal', 'Portal statements')],
      waitingRuns: [waitingRun('run-wait', 'wf-portal')],
      queuedRuns: [queueEntry('run-queued', 'wf-portal')],
    })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={(runId) => stopped.push(runId)} />)

    // Both rows carry exactly one Stop button each (no confirm UI yet).
    expect(buttonsWith('Stop')).toHaveLength(2)
    expect(buttonsWith('Confirm stop')).toHaveLength(0)

    // First click on the waiting row's Stop: inline confirm appears, nothing sent.
    click(buttonsWith('Stop')[0] as HTMLButtonElement)
    expect(buttonsWith('Confirm stop')).toHaveLength(1)
    expect(buttonsWith('Keep')).toHaveLength(1)
    expect(stopped).toEqual([])

    // Keep: back to the plain Stop, still nothing sent.
    click(buttonsWith('Keep')[0] as HTMLButtonElement)
    expect(buttonsWith('Stop')).toHaveLength(2)
    expect(buttonsWith('Confirm stop')).toHaveLength(0)
    expect(stopped).toEqual([])

    // Confirm on the QUEUED row: the run id is sent.
    click(buttonsWith('Stop')[1] as HTMLButtonElement)
    click(buttonsWith('Confirm stop')[0] as HTMLButtonElement)
    expect(stopped).toEqual(['run-queued'])
  })

  test('after the stop the parent re-renders with the refreshed snapshot: the row is gone', async () => {
    let snap = baseSnapshot({
      workflows: [portalWorkflow('wf-portal', 'Portal statements')],
      waitingRuns: [waitingRun('run-wait', 'wf-portal')],
    })
    const onStopRun = (runId: string): void => {
      // The background removed the run from the waiting set; the parent's
      // refresh produces the snapshot without it.
      snap = baseSnapshot({ workflows: snap.workflows })
      render(<StatusSections snapshot={snap} now={NOW} onEngageHold={() => undefined} onStopRun={onStopRun} />)
      expect(runId).toBe('run-wait')
    }
    render(<StatusSections snapshot={snap} now={NOW} onEngageHold={() => undefined} onStopRun={onStopRun} />)
    expect(textOf(container)).toContain('Portal statements')
    expect(textOf(container)).toContain('needs sign-in')

    click(buttonsWith('Stop')[0] as HTMLButtonElement)
    click(buttonsWith('Confirm stop')[0] as HTMLButtonElement)

    expect(textOf(container)).not.toContain('Portal statements')
    expect(textOf(container)).toContain('Nothing is running, and nothing is waiting.')
    expect(buttonsWith('Stop')).toHaveLength(0)
  })

  test('a held device shows the same Stop on its held rows (held runs live in the same lists)', () => {
    const snapshot = baseSnapshot({
      held: true,
      workflows: [portalWorkflow('wf-portal', 'Portal statements')],
      queuedRuns: [queueEntry('run-held', 'wf-portal')],
    })
    render(<StatusSections snapshot={snapshot} now={NOW} onEngageHold={() => undefined} onStopRun={() => undefined} />)
    // The hold banner owns release; the held queued row still offers Stop.
    expect(buttonsWith('Stop')).toHaveLength(1)
    expect(buttonsWith('Stop everything')).toHaveLength(0) // already held
  })
})

describe('SignInRequestsSection per-run stop actions', () => {
  test('each run inside a request carries Stop → Confirm stop; the OTHER run is untouched', async () => {
    const stopped: string[] = []
    const snapshot = baseSnapshot({
      workflows: [portalWorkflow('wf-portal', 'Portal statements'), portalWorkflow('wf-invoices', 'Portal invoices')],
      signInRequests: [signInRequest({ waitingRunCount: 2 })],
      waitingRuns: [waitingRun('run-a', 'wf-portal'), waitingRun('run-b', 'wf-invoices')],
    })
    render(
      <SignInRequestsSection
        snapshot={snapshot}
        now={NOW}
        onBringForward={() => Promise.resolve({ type: 'operation-result', request: 'bring-window-forward', ok: true })}
        onStopRun={async (runId) => {
          stopped.push(runId)
          return { type: 'operation-result', request: 'stop-run', ok: true }
        }}
      />,
    )

    expect(textOf(container)).toContain('Portal statements')
    expect(textOf(container)).toContain('Portal invoices')
    expect(buttonsWith('Stop')).toHaveLength(2) // one per joined run

    // First click on run-a's Stop: inline confirm replaces it (per row).
    click(buttonsWith('Stop')[0] as HTMLButtonElement)
    expect(buttonsWith('Confirm stop')).toHaveLength(1)
    expect(buttonsWith('Stop')).toHaveLength(1) // run-b still plain

    click(buttonsWith('Confirm stop')[0] as HTMLButtonElement)
    await flush()
    expect(stopped).toEqual(['run-a'])
  })

  test('a declined stop (the run resumed meanwhile) renders the honest inline text, not an error popup', async () => {
    const snapshot = baseSnapshot({
      workflows: [portalWorkflow('wf-portal', 'Portal statements')],
      signInRequests: [signInRequest()],
      waitingRuns: [waitingRun('run-a', 'wf-portal')],
    })
    render(
      <SignInRequestsSection
        snapshot={snapshot}
        now={NOW}
        onBringForward={() => Promise.resolve(null)}
        onStopRun={() => Promise.resolve({ type: 'operation-result', request: 'stop-run', ok: false, error: 'This run is not waiting or queued anymore — nothing to stop.' })}
      />,
    )
    click(buttonsWith('Stop')[0] as HTMLButtonElement)
    click(buttonsWith('Confirm stop')[0] as HTMLButtonElement)
    await flush()
    expect(textOf(container)).toContain('This run is not waiting or queued anymore — nothing to stop.')
  })

  test('after the stop the parent re-renders with the refreshed snapshot: the run row (and the last request) disappear', async () => {
    let snap = baseSnapshot({
      workflows: [portalWorkflow('wf-portal', 'Portal statements')],
      signInRequests: [signInRequest()],
      waitingRuns: [waitingRun('run-a', 'wf-portal')],
    })
    const onStopRun = async (runId: string): Promise<OperationResult | null> => {
      // The background ended the run and closed the request; the refresh
      // produces a snapshot without either.
      snap = baseSnapshot({ workflows: snap.workflows })
      render(<SignInRequestsSection snapshot={snap} now={NOW} onBringForward={() => Promise.resolve(null)} onStopRun={onStopRun} />)
      expect(runId).toBe('run-a')
      return { type: 'operation-result', request: 'stop-run', ok: true }
    }
    render(<SignInRequestsSection snapshot={snap} now={NOW} onBringForward={() => Promise.resolve(null)} onStopRun={onStopRun} />)
    expect(textOf(container)).toContain('Sign in to portal.supplier.example')

    click(buttonsWith('Stop')[0] as HTMLButtonElement)
    click(buttonsWith('Confirm stop')[0] as HTMLButtonElement)
    await flush()

    // The whole section disappears with the last request on the site
    // (spec: the sign-in request disappears from the panel).
    expect(textOf(container)).toBe('')
  })

  test('a request with no joinable runs renders no run rows (early-check requests)', () => {
    const snapshot = baseSnapshot({
      signInRequests: [signInRequest({ source: 'early-check' })],
    })
    render(
      <SignInRequestsSection
        snapshot={snapshot}
        now={NOW}
        onBringForward={() => Promise.resolve(null)}
        onStopRun={() => Promise.resolve(null)}
      />,
    )
    expect(buttonsWith('Stop')).toHaveLength(0)
    expect(buttonsWith('Bring window forward')).toHaveLength(1)
  })
})
