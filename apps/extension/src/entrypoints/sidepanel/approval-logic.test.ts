/**
 * Pure approval-flow tests (task 4.3): the approval screen content generated
 * from `renderWorkflow` (every sentence present, downloads line conditional),
 * the permission-result interpretation, and the "declined → stays
 * unscheduled" state machine. Plain Node — no browser, no react.
 */

import { describe, expect, test } from 'vitest'
import { renderWorkflow, validateWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import {
  DECLINE_NOTICE,
  buildApprovalView,
  initialApprovalFlowState,
  interpretPermissionResult,
  onApprovalReply,
  onDeclineReply,
  onPermissionResolved,
  onScheduleReply,
  planPermissionRequest,
  startApproval,
  startDecline,
  type ApprovalFlowState,
} from './approval-logic'

/* ------------------------------------------------------------------ */
/* Fixtures: schema-valid documents (validated below to catch drift)   */
/* ------------------------------------------------------------------ */

function docWithSteps(steps: WorkflowDocument['steps'], domains: string[] = ['portal.supplier.example']): WorkflowDocument {
  return {
    id: 'wf-portal',
    schema: '1.0',
    version: 3,
    name: 'Portal statements',
    kind: 'fetch',
    permissions: { domains, writes: false },
    inputs: {},
    steps,
  }
}

const readDoc = docWithSteps([
  { id: 'open', type: 'navigate', url: 'https://portal.supplier.example/list', expect: { textVisible: 'Statements' } },
  { id: 'read', type: 'extract', target: { locators: ['role=table[name=Statements]'] }, expect: { elementPresent: 'role=table[name=Statements]' } },
])

const downloadDoc = docWithSteps([
  { id: 'open', type: 'navigate', url: 'https://portal.supplier.example/list', expect: { textVisible: 'Statements' } },
  {
    id: 'fetch-file',
    type: 'download',
    effect: 'read',
    target: { locators: ['role=link[name=Download]'] },
    saveAs: 'statements.csv',
    expect: { minBytes: 1 },
  },
])

function flow(overrides: Partial<ApprovalFlowState> = {}): ApprovalFlowState {
  return { ...initialApprovalFlowState(), ...overrides }
}

/* ------------------------------------------------------------------ */
/* Approval screen content (from renderWorkflow)                       */
/* ------------------------------------------------------------------ */

describe('buildApprovalView', () => {
  test('carries the summary and EVERY step sentence of renderWorkflow, in order', () => {
    const view = buildApprovalView(readDoc)
    const rendered = renderWorkflow(readDoc)
    expect(view.summary).toBe(rendered.summary)
    expect(view.summary).toContain('Portal statements')
    expect(view.steps).toEqual(rendered.steps)
    expect(view.steps).toHaveLength(2)
    // Spot-check the plain-language sentences really made it through.
    expect(view.steps[0]).toContain('Open https://portal.supplier.example/list')
    expect(view.steps[1]).toContain('Read')
    expect(view.sites).toEqual(['portal.supplier.example'])
  })

  test('access line lists the domains from computeApprovalRequest', () => {
    const view = buildApprovalView(readDoc)
    expect(view.accessLine).toBe('This will request access to portal.supplier.example.')
    expect(view.accessLine).toContain('portal.supplier.example')
  })

  test('downloads line is present when a download step needs the permission', () => {
    const view = buildApprovalView(downloadDoc)
    expect(view.downloadsLine).not.toBeNull()
    expect(view.downloadsLine).toContain('downloads')
  })

  test('downloads line is absent for read-only workflows', () => {
    expect(buildApprovalView(readDoc).downloadsLine).toBeNull()
  })

  test('multi-domain workflows list every domain in the access line', () => {
    const view = buildApprovalView(
      docWithSteps([{ id: 'open', type: 'navigate', url: 'https://a.example/x' }], ['a.example', 'cdn.a.example']),
    )
    expect(view.accessLine).toBe('This will request access to a.example, cdn.a.example.')
  })

  test('fixtures stay schema-valid (guards the tests themselves against drift)', () => {
    expect(validateWorkflow(readDoc).ok).toBe(true)
    expect(validateWorkflow(downloadDoc).ok).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* The permission request plan                                         */
/* ------------------------------------------------------------------ */

describe('planPermissionRequest', () => {
  test('downloads workflows request origins plus the downloads permission', () => {
    const plan = planPermissionRequest(downloadDoc)
    expect(plan.needsRequest).toBe(true)
    expect(plan.origins).toEqual(['*://*.portal.supplier.example/*'])
    expect(plan.permissions).toEqual(['downloads'])
  })

  test('read-only workflows request origins only', () => {
    const plan = planPermissionRequest(readDoc)
    expect(plan.origins).toEqual(['*://*.portal.supplier.example/*'])
    expect(plan.permissions).toEqual([])
    expect(plan.needsRequest).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Permission result interpretation                                    */
/* ------------------------------------------------------------------ */

describe('interpretPermissionResult', () => {
  test('only an explicit resolved true counts as granted', () => {
    expect(interpretPermissionResult(true, false)).toBe('granted')
  })

  test('resolved false (user declined) is declined', () => {
    expect(interpretPermissionResult(false, false)).toBe('declined')
  })

  test('a rejection (cancelled prompt / gesture lost) is declined', () => {
    expect(interpretPermissionResult(undefined, true)).toBe('declined')
    expect(interpretPermissionResult(true, true)).toBe('declined')
  })

  test('an undefined answer is declined (safe direction)', () => {
    expect(interpretPermissionResult(undefined, false)).toBe('declined')
  })
})

/* ------------------------------------------------------------------ */
/* The flow state machine: declined → stays unscheduled                */
/* ------------------------------------------------------------------ */

const APPROVED_OK = { type: 'approval-result', workflowId: 'wf-portal', version: 3, outcome: 'approved', ok: true } as const
const DECLINED_OK = { type: 'approval-result', workflowId: 'wf-portal', version: 3, outcome: 'declined', ok: true } as const
const SCHEDULE_OK = { type: 'operation-result', request: 'schedule-version', ok: true } as const

describe('approval flow transitions', () => {
  test('start guards double clicks: only a pending flow starts', () => {
    expect(startApproval(flow()).phase).toBe('busy')
    expect(startApproval(flow({ phase: 'busy' }))).toEqual(flow({ phase: 'busy' }))
    expect(startDecline(flow({ phase: 'recording' }))).toEqual(flow({ phase: 'recording' }))
  })

  test('DECLINED permission → declined-unscheduled, never scheduled, notice surfaced', () => {
    const afterPrompt = onPermissionResolved(startApproval(flow()), interpretPermissionResult(false, false))
    expect(afterPrompt.phase).toBe('declined-unscheduled')
    expect(afterPrompt.scheduled).toBe(false)
    expect(afterPrompt.notice).toBe(DECLINE_NOTICE)
    expect(DECLINE_NOTICE).toContain('stays unscheduled')
  })

  test('declined permission still records the decline with the background', () => {
    const afterPrompt = onPermissionResolved(startApproval(flow()), 'declined')
    const afterReply = onDeclineReply(afterPrompt, DECLINED_OK)
    expect(afterReply.phase).toBe('declined-unscheduled')
    expect(afterReply.scheduled).toBe(false)
    expect(afterReply.notice).toBe(DECLINE_NOTICE)
  })

  test('cancelled prompt (rejected request) follows the declined path', () => {
    const afterPrompt = onPermissionResolved(startApproval(flow()), interpretPermissionResult(undefined, true))
    expect(afterPrompt.phase).toBe('declined-unscheduled')
    expect(afterPrompt.scheduled).toBe(false)
  })

  test('granted permission → approve recorded → scheduled (happy path)', () => {
    let state = startApproval(flow())
    state = onPermissionResolved(state, interpretPermissionResult(true, false))
    expect(state.phase).toBe('recording')
    state = onApprovalReply(state, APPROVED_OK)
    expect(state.phase).toBe('recording')
    expect(state.scheduled).toBe(false)
    state = onScheduleReply(state, SCHEDULE_OK)
    expect(state.phase).toBe('scheduled')
    expect(state.scheduled).toBe(true)
    expect(state.notice).toBeNull()
  })

  test('an explicit Decline click leaves the version unscheduled', () => {
    const state = onDeclineReply(startDecline(flow()), DECLINED_OK)
    expect(state.phase).toBe('declined-unscheduled')
    expect(state.scheduled).toBe(false)
    expect(state.notice).toBe(DECLINE_NOTICE)
  })

  test('a silent background (null replies) never schedules', () => {
    const approvalLost = onApprovalReply(flow({ phase: 'recording' }), null)
    expect(approvalLost.phase).toBe('failed')
    expect(approvalLost.scheduled).toBe(false)

    const scheduleLost = onScheduleReply(flow({ phase: 'recording' }), null)
    expect(scheduleLost.phase).toBe('approved-unscheduled')
    expect(scheduleLost.scheduled).toBe(false)

    const declineLost = onDeclineReply(flow({ phase: 'busy' }), null)
    expect(declineLost.phase).toBe('failed')
    expect(declineLost.scheduled).toBe(false)
  })

  test('failure replies surface the error and keep the version unscheduled', () => {
    const approvalFailed = onApprovalReply(flow({ phase: 'recording' }), { ...APPROVED_OK, ok: false, error: 'version-not-found' })
    expect(approvalFailed.phase).toBe('failed')
    expect(approvalFailed.scheduled).toBe(false)
    expect(approvalFailed.notice).toBe('version-not-found')

    const scheduleFailed = onScheduleReply(flow({ phase: 'recording' }), {
      type: 'operation-result',
      request: 'schedule-version',
      ok: false,
      error: 'cron parse failed',
    })
    expect(scheduleFailed.phase).toBe('approved-unscheduled')
    expect(scheduleFailed.scheduled).toBe(false)
    expect(scheduleFailed.notice).toBe('cron parse failed')
  })

  test('a declined approval reply from the background keeps the decline notice', () => {
    const state = onApprovalReply(flow({ phase: 'recording' }), DECLINED_OK)
    expect(state.phase).toBe('declined-unscheduled')
    expect(state.scheduled).toBe(false)
    expect(state.notice).toBe(DECLINE_NOTICE)
  })
})
