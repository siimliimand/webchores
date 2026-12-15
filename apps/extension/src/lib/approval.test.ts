import { describe, expect, test } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { computeApprovalRequest } from './approval'
import { applyBadge, deriveBadge, type BadgeApplier } from './badge'
import type { RunState } from '@bwa/interpreter'

function docWith(stepTypes: string[], domains: string[]): WorkflowDocument {
  return {
    id: 'wf-test',
    schema: '1.0',
    version: 1,
    name: 'Test workflow',
    kind: 'fetch',
    permissions: { domains, writes: false },
    steps: stepTypes.map((type, index) => ({
      id: `s${index + 1}`,
      type,
      ...(type === 'navigate' ? { url: 'https://x.example/list' } : {}),
      ...(type === 'click' ? { effect: 'read' as const, target: { locators: ['role=button[name=Go]'] } } : {}),
    })),
  } as unknown as WorkflowDocument
}

describe('computeApprovalRequest', () => {
  test('one per-scheme pattern pair per domain, no optional permissions for plain steps', () => {
    const request = computeApprovalRequest(
      docWith(['navigate', 'click'], ['portal.supplier.example', 'cdn.portal.supplier.example']),
    )
    expect(request.origins).toEqual([
      'http://*.portal.supplier.example/*',
      'https://*.portal.supplier.example/*',
      'http://*.cdn.portal.supplier.example/*',
      'https://*.cdn.portal.supplier.example/*',
    ])
    expect(request.optionalPermissions).toEqual([])
  })

  test('deduplicates domains and requests downloads for download and save_page steps', () => {
    expect(computeApprovalRequest(docWith(['navigate'], ['a.example', 'a.example'])).origins).toEqual([
      'http://*.a.example/*',
      'https://*.a.example/*',
    ])
    expect(computeApprovalRequest(docWith(['download'], ['a.example'])).optionalPermissions).toEqual(['downloads'])
    expect(computeApprovalRequest(docWith(['save_page'], ['a.example'])).optionalPermissions).toEqual(['downloads'])
    // add-workflow-memory (task 4.5): a collect step writes its CSV into Downloads.
    expect(computeApprovalRequest(docWith(['collect'], ['a.example'])).optionalPermissions).toEqual(['downloads'])
  })

  test('one domain requests exactly the sorted http+https pair (soak finding, Chrome 158)', () => {
    // `*://*.x.com/*` THREW on CfT 158.0.8127.107 ("Only permissions
    // specified in the manifest may be requested") — the per-scheme pair
    // resolves, because each pattern sits inside ONE declared
    // optional_host_permissions entry (http and https are separate there).
    expect(computeApprovalRequest(docWith(['navigate'], ['x.com'])).origins).toEqual([
      'http://*.x.com/*',
      'https://*.x.com/*',
    ])
  })

  test('two domains dedupe to a deterministic list, declaration order kept', () => {
    // NO global sort on purpose: requestedOrigins[0] must stay the FIRST
    // DECLARED domain (the snapshot's primary-site rule, view-model.ts
    // primarySiteOfEntry). Each domain's pair is still sorted http→https.
    expect(computeApprovalRequest(docWith(['navigate'], ['b.example', 'a.example'])).origins).toEqual([
      'http://*.b.example/*',
      'https://*.b.example/*',
      'http://*.a.example/*',
      'https://*.a.example/*',
    ])
  })
})

function run(status: RunState['status']): RunState {
  return {
    runId: `run-${status}`,
    workflowId: 'wf-test',
    occurrence: null,
    trigger: 'on-demand',
    status,
    stepIndex: 0,
    vars: {},
    resolvedInputs: {},
    restartCount: 0,
    startedAtDueRef: '2026-01-01T00:00:00.000Z',
    log: [],
  } as unknown as RunState
}

describe('deriveBadge', () => {
  test('idle when nothing happens', () => {
    expect(deriveBadge({ openSignInRequests: 0, held: false, activeRun: null, waitingRuns: [], awayUnseen: false })).toEqual({
      kind: 'idle',
      state: { text: null, color: null, title: null },
    })
  })

  test('running while a run is active', () => {
    const badge = deriveBadge({ openSignInRequests: 0, held: false, activeRun: run('running'), waitingRuns: [], awayUnseen: false })
    expect(badge.kind).toBe('running')
    expect(badge.state.color).toBe('#1a73e8')
  })

  test('needs-signin for a sign-in wait, even while another run is active', () => {
    const badge = deriveBadge({
      openSignInRequests: 0,
      held: false,
      activeRun: run('running'),
      waitingRuns: [run('sign-in-requested')],
      awayUnseen: false,
    })
    expect(badge.kind).toBe('needs-signin')
    expect(badge.state.text).toBe('!')
  })


  test('needs-signin for an open request even with no waiting run yet (early check)', () => {
    const badge = deriveBadge({ openSignInRequests: 1, held: false, activeRun: null, waitingRuns: [], awayUnseen: false })
    expect(badge.kind).toBe('needs-signin')
    expect(badge.state.text).toBe('!')
  })

  test('needs-attention outranks sign-in and running', () => {
    expect(
      deriveBadge({
        openSignInRequests: 0,
        held: true,
        activeRun: run('running'),
        waitingRuns: [run('sign-in-requested'), run('ask-human')],
        awayUnseen: false,
      }).kind,
    ).toBe('needs-attention')
    expect(
      deriveBadge({ openSignInRequests: 0, held: false, activeRun: run('running'), waitingRuns: [run('ask-human')], awayUnseen: false }).state.title,
    ).toBe('A run needs your answer')
    expect(deriveBadge({ openSignInRequests: 0, held: true, activeRun: null, waitingRuns: [], awayUnseen: false }).state.title).toBe('Runs are on hold')
  })
})

describe('applyBadge', () => {
  test('applies text, color and title, clearing the badge when idle', async () => {
    const calls: Record<string, unknown> = {}
    const action = {
      setBadgeText: async (d: { text: string }) => {
        calls.text = d.text
      },
      setBadgeBackgroundColor: async (d: { color: string }) => {
        calls.color = d.color
      },
      setTitle: async (d: { title: string }) => {
        calls.title = d.title
      },
    } satisfies BadgeApplier

    await applyBadge(action, { text: '!', color: '#f9ab00', title: 'A site needs you to sign in' })
    expect(calls).toEqual({
      text: '!',
      color: '#f9ab00',
      title: 'A site needs you to sign in',
    })

    await applyBadge(action, { text: null, color: null, title: null })
    expect(calls.text).toBe('')
    expect(calls.color).toBe('#f9ab00') // stale color is harmless with empty text
    expect(calls.title).toBe('WebChores: Browser Workflow Automation')
  })
})
