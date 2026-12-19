/**
 * Pure approval-flow tests (task 4.3): the approval screen content generated
 * from `renderWorkflow` (every sentence present, downloads line conditional),
 * the permission-result interpretation, and the "declined → stays
 * unscheduled" state machine. Plain Node — no browser, no react.
 */

import { describe, expect, test } from 'vitest'
import { renderWorkflow, validateWorkflow, type WorkflowDocument } from '@bwa/workflow-schema'
import { onboardingCopy } from '../../onboarding/copy'
import {
  DECLINE_NOTICE,
  GATE_APPROVAL_BLOCKED_LINE,
  GATE_PENDING_LINE,
  RETIRE_STALE_LINE,
  buildApprovalView,
  catchUpPhrase,
  gateStillRunning,
  gateStatusLabel,
  initialApprovalFlowState,
  interpretPermissionResult,
  lateWindowPhrase,
  onApprovalReply,
  onDeclineReply,
  onPermissionResolved,
  onScheduleReply,
  ownerWarningLine,
  planPermissionRequest,
  retireReasonError,
  singleSessionNoteLine,
  startApproval,
  startDecline,
  type ApprovalFlowState,
} from './approval-logic'
import { buildApprovalDiff } from './view-model'
import type { ScheduleOwnerReply } from '../../lib/protocol'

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

describe('buildApprovalView memory lines (add-workflow-memory task 5.1)', () => {
  test('a workflow without memory has none', () => {
    expect(buildApprovalView(readDoc).memoryLines).toEqual([])
  })

  test('a collecting workflow explains what is remembered and where version 2 continues', () => {
    const doc = docWithSteps([
      { id: 'open', type: 'navigate', url: 'https://shop.example/p?page={{page}}', expect: { textVisible: 'Products' } },
      { id: 'read', type: 'extract', set: 'products', target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } }, expect: { textVisible: 'Products' } },
      { id: 'save', type: 'collect', source: 'products', columns: [{ name: 'Name', locators: ['role=heading'] }], saveAs: 'WebChores/p.csv' },
    ], ['shop.example'])
    const withMemory = { ...doc, inputs: { page: { type: 'number' as const, default: 1, remember: { add: 1 } } } }
    const lines = buildApprovalView(withMemory, {
      memory: {
        values: { page: { value: '8', type: 'number', setBy: 'run', at: '2026-12-10T08:00:00.000Z' } },
        collections: [{ stepId: 'save', rows: 340, bytes: 1000, updatedAt: '2026-12-10T08:00:00.000Z', file: 'WebChores/p.csv' }],
      },
    }).memoryLines
    expect(lines).toContain('It continues from "page" = 8, where the earlier runs stopped.')
    expect(lines).toContain('It keeps the 340 rows already collected in "WebChores/p.csv".')
    expect(lines.join(' ')).toContain('changes you make in that file are lost')
  })
})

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

  test('the attachment line appears IFF an email output attaches a file, with the pinned wording (add-email-file-attachments task 3.4)', () => {
    const attachDoc = docWithSteps([
      { id: 'open', type: 'navigate', url: 'https://portal.supplier.example/list', expect: { textVisible: 'Statements' } },
      {
        id: 'fetch-file',
        type: 'download',
        effect: 'read',
        target: { locators: ['role=link[name=Download]'] },
        saveAs: 'statements.csv',
        expect: { minBytes: 1 },
      },
      { id: 'send', type: 'output', kind: 'email_notice', to: 'owner', attach: 'fetch-file' },
    ])
    const view = buildApprovalView(attachDoc)
    expect(view.attachmentLine).toBe('The file this workflow downloads passes through our server to your email address.')
    // The per-step renderer sentence (schema package, task 1.1) rides the steps automatically.
    expect(view.steps.some((sentence) => sentence.includes('passes through our server'))).toBe(true)
  })

  test('the attachment line is absent when no output attaches a file', () => {
    expect(buildApprovalView(downloadDoc).attachmentLine).toBeNull()
    expect(buildApprovalView(readDoc).attachmentLine).toBeNull()
  })

  test('multi-domain workflows list every domain in the access line', () => {
    const view = buildApprovalView(
      docWithSteps([{ id: 'open', type: 'navigate', url: 'https://a.example/x' }], ['a.example', 'cdn.a.example']),
    )
    expect(view.accessLine).toBe('This will request access to a.example, cdn.a.example.')
  })

  test('the Schedule section states the catch-up policy + the late-run window in plain words (task 2.4)', () => {
    // No trigger → no schedule section at all.
    expect(buildApprovalView(readDoc).scheduleLines).toEqual([])

    // Declared `each` + declared 2-day window.
    const scheduled: WorkflowDocument = {
      ...readDoc,
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', lateRunDays: 2, catchUp: 'each' },
    }
    const view = buildApprovalView(scheduled)
    // Task 4.2 of harden-run-correctness → now add-onboarding task 2.3:
    // the check runs by default (earlyCheck absent), so the single-session
    // note joins the section — its copy moved to onboardingCopy
    // .singleSessionNote (decision 4). The monthly cron also gains the
    // add-onboarding task 2.2 expectation lines (monthly + bank), between
    // the late window and the note.
    expect(view.scheduleLines).toEqual([
      'If your computer was off, each missed run is fetched.',
      'A missed run may still start up to 2 days late.',
      onboardingCopy.expectations.monthly,
      onboardingCopy.expectations.bank,
      onboardingCopy.singleSessionNote,
    ])

    // Declared `latest` + declared hour window.
    const latestHourly: WorkflowDocument = {
      ...readDoc,
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', lateRunHours: 6, catchUp: 'latest' },
    }
    expect(buildApprovalView(latestHourly).scheduleLines.slice(0, 2)).toEqual([
      'If your computer was off, it runs once when you return.',
      'A missed run may still start up to 6 hours late.',
    ])

    // NO declared window → the contractual default phrase (design decision 7).
    const noWindow: WorkflowDocument = {
      ...readDoc,
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC' },
    }
    expect(buildApprovalView(noWindow).scheduleLines[1]).toBe(
      'A missed run may still start until the next run is due (at most 7 days late).',
    )
  })

  test('fixtures stay schema-valid (guards the tests themselves against drift)', () => {
    expect(validateWorkflow(readDoc).ok).toBe(true)
    expect(validateWorkflow(downloadDoc).ok).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* The Schedule section's phrase builders (task 2.4)                   */
/* ------------------------------------------------------------------ */

describe('catchUpPhrase / lateWindowPhrase (task 2.4, design decisions 6/7)', () => {
  const triggerOf = (overrides: Record<string, unknown>): WorkflowDocument => ({
    ...readDoc,
    trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC', ...overrides },
  })

  test('a time-relative input default derives each; without one it derives latest; explicit wins', () => {
    // Derived `latest` (no time-relative inputs — a fixed-value input does
    // NOT count, design decision 6).
    expect(catchUpPhrase(triggerOf({}))).toBe('If your computer was off, it runs once when you return.')
    // Derived `each`: a `previous_month` input default means every missed
    // occurrence produces a different result.
    const monthInputDoc: WorkflowDocument = {
      ...readDoc,
      inputs: { month: { type: 'month', default: 'previous_month' } },
      trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC' },
    }
    expect(catchUpPhrase(monthInputDoc)).toBe('If your computer was off, each missed run is fetched.')
    // An explicit declaration always wins.
    expect(catchUpPhrase(triggerOf({ catchUp: 'each' }))).toBe('If your computer was off, each missed run is fetched.')
    expect(catchUpPhrase(triggerOf({ catchUp: 'latest' }))).toBe('If your computer was off, it runs once when you return.')
    // No trigger → empty (the section is omitted).
    expect(catchUpPhrase(readDoc)).toBe('')
  })

  test('the window phrase: declared days/hours verbatim, else the contractual default', () => {
    expect(lateWindowPhrase(triggerOf({ lateRunDays: 3 }))).toBe('A missed run may still start up to 3 days late.')
    expect(lateWindowPhrase(triggerOf({ lateRunHours: 12 }))).toBe('A missed run may still start up to 12 hours late.')
    expect(lateWindowPhrase(triggerOf({}))).toBe('A missed run may still start until the next run is due (at most 7 days late).')
    expect(lateWindowPhrase(readDoc)).toBe('')
  })
})

/* ------------------------------------------------------------------ */
/* The sign-in expectation (add-onboarding task 2.2, design decision 3) */
/* ------------------------------------------------------------------ */

describe('the Schedule section states the sign-in expectation (add-onboarding task 2.2)', () => {
  test('a daily cron states the subweekly line + the bank line', () => {
    const daily: WorkflowDocument = { ...readDoc, trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC' } }
    const lines = buildApprovalView(daily).scheduleLines
    expect(lines).toContain(onboardingCopy.expectations.subweekly)
    expect(lines).toContain(onboardingCopy.expectations.bank)
    // Frequency line first, bank line right after it.
    expect(lines.indexOf(onboardingCopy.expectations.subweekly)).toBe(lines.indexOf(onboardingCopy.expectations.bank) - 1)
  })

  test('a monthly cron states the monthly line + the bank line (never the subweekly one)', () => {
    const monthly: WorkflowDocument = { ...readDoc, trigger: { type: 'schedule', cron: '0 8 1 * *', timezone: 'UTC' } }
    const lines = buildApprovalView(monthly).scheduleLines
    expect(lines).toContain(onboardingCopy.expectations.monthly)
    expect(lines).not.toContain(onboardingCopy.expectations.subweekly)
    expect(lines).toContain(onboardingCopy.expectations.bank)
  })

  test('a trigger-less doc gains no expectation lines (the section stays omitted)', () => {
    expect(buildApprovalView(readDoc).scheduleLines).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* The single-session note (add-onboarding task 2.3, decision 4)        */
/* ------------------------------------------------------------------ */

describe('singleSessionNoteLine (add-onboarding task 2.3, decision 4)', () => {
  const checkDoc: WorkflowDocument = { ...readDoc, trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC' } }
  const checkOffDoc: WorkflowDocument = {
    ...readDoc,
    trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', earlyCheck: false },
  }

  test('default (the note not yet shown) a check-on doc shows the note, worded as onboardingCopy.singleSessionNote', () => {
    expect(singleSessionNoteLine(checkDoc, false)).toBe(onboardingCopy.singleSessionNote)
    // buildApprovalView's default keeps every pre-existing caller's
    // behaviour: the first approval view shows the note.
    expect(buildApprovalView(checkDoc).scheduleLines).toContain(onboardingCopy.singleSessionNote)
    // A switch beside it, not a field to edit.
    expect(onboardingCopy.singleSessionNote).not.toContain('earlyCheck')
  })

  test('with singleSessionNoteShown: true the note is absent (once per workflow)', () => {
    expect(singleSessionNoteLine(checkDoc, true)).toBeNull()
    expect(buildApprovalView(checkDoc, { singleSessionNoteShown: true }).scheduleLines).not.toContain(
      onboardingCopy.singleSessionNote,
    )
  })

  test('an earlyCheck:false doc never shows the note (the summary already says the check is off)', () => {
    expect(singleSessionNoteLine(checkOffDoc, false)).toBeNull()
    expect(buildApprovalView(checkOffDoc, { singleSessionNoteShown: false }).scheduleLines).not.toContain(
      onboardingCopy.singleSessionNote,
    )
  })

  test('a trigger-less doc never shows the note', () => {
    expect(singleSessionNoteLine(readDoc, false)).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* The permission request plan                                         */
/* ------------------------------------------------------------------ */

describe('planPermissionRequest', () => {
  test('downloads workflows request origins plus the downloads permission', () => {
    const plan = planPermissionRequest(downloadDoc)
    expect(plan.needsRequest).toBe(true)
    expect(plan.origins).toEqual(['http://*.portal.supplier.example/*', 'https://*.portal.supplier.example/*'])
    expect(plan.permissions).toEqual(['downloads'])
  })

  test('read-only workflows request origins only', () => {
    const plan = planPermissionRequest(readDoc)
    expect(plan.origins).toEqual(['http://*.portal.supplier.example/*', 'https://*.portal.supplier.example/*'])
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

/* ------------------------------------------------------------------ */
/* The schedule-move warning (task 5.2, design decision 8)             */
/* ------------------------------------------------------------------ */

function ownerReply(overrides: Partial<ScheduleOwnerReply> = {}): ScheduleOwnerReply {
  return { type: 'schedule-owner', workflowId: 'wf_monthly', ownedHere: false, deviceName: 'Laptop A', ...overrides }
}

describe('ownerWarningLine', () => {
  test('a foreign owner with a name produces the exact move warning', () => {
    expect(ownerWarningLine(ownerReply())).toBe(
      'This workflow is scheduled on Laptop A; approving moves it here',
    )
  })

  test('this device owning the schedule keeps the screen silent', () => {
    expect(ownerWarningLine(ownerReply({ ownedHere: true, deviceName: 'This PC' }))).toBeNull()
  })

  test('no live owner (ownedHere with no name) keeps the screen silent', () => {
    expect(ownerWarningLine(ownerReply({ ownedHere: true, deviceName: undefined }))).toBeNull()
  })

  test('a foreign owner with an EMPTY name keeps the screen silent', () => {
    expect(ownerWarningLine(ownerReply({ deviceName: '' }))).toBeNull()
  })

  test('an unreachable backend (ownedHere + error) and a lost reply keep it silent', () => {
    expect(ownerWarningLine(ownerReply({ ownedHere: true, deviceName: undefined, error: 'fetch failed' }))).toBeNull()
    expect(ownerWarningLine(null)).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Watch sentences (add-watch-workflows task 3.3)                      */
/* ------------------------------------------------------------------ */

describe('buildApprovalView: the Watch disclosure (add-watch-workflows task 3.3)', () => {
  const watchSteps: WorkflowDocument['steps'] = [
    { id: 'go', type: 'navigate', url: 'https://portal.supplier.example/notices', expect: { textVisible: 'Notices' } },
    {
      id: 'rows',
      type: 'extract',
      set: 'rows_var',
      target: { locators: ['css=ul.notices li'], within: { role: 'list', containsText: 'Notices' } },
      expect: { elementPresent: 'css=ul.notices li' },
    },
    { id: 'check_updates', type: 'compare', source: 'rows_var' },
  ]
  const watchDoc: WorkflowDocument = {
    id: 'wf-watch',
    schema: '1.0',
    version: 1,
    name: 'Watch the notices',
    kind: 'watch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: watchSteps,
  }
  const withLines: WorkflowDocument = {
    ...watchDoc,
    steps: [...watchSteps, { id: 'notify', type: 'output', kind: 'email_notice', subject: 'Notices', includeChanges: true }],
  }

  test('the includeChanges disclosure appears IFF the email output declares includeChanges', () => {
    const view = buildApprovalView(withLines)
    expect(view.changeLinesLine).toBe('The changed items this workflow finds pass through our server on their way to your email address.')
    // The per-step renderer sentence rides the steps automatically.
    expect(view.steps.some((sentence) => sentence.includes('changed lines pass through our server'))).toBe(true)

    // Off by default: the count-only workflow keeps item text on the device.
    const quiet = buildApprovalView(watchDoc)
    expect(quiet.changeLinesLine).toBeNull()
    // And a fetch workflow has nothing to disclose either.
    expect(buildApprovalView(readDoc).changeLinesLine).toBeNull()
  })

  test('the baseline-reset diff sentence renders through the pinned describeChange wording', () => {
    // A version that changes the report mode produces the `baseline-reset`
    // diff record; the diff view maps it to the pinned sentence.
    const v2: WorkflowDocument = {
      ...watchDoc,
      version: 2,
      steps: watchSteps.map((step) => (step.id === 'check_updates' ? { ...step, report: 'new_and_removed' as const } : step)),
    }
    expect(validateWorkflow(v2)).toMatchObject({ ok: true })
    const diff = buildApprovalDiff(v2, { version: 1, doc: watchDoc })
    const reset = diff.changes.find((row) => row.change.kind === 'baseline-reset')
    expect(reset?.sentence).toBe('The next check starts a new baseline.')
  })
})

/* ------------------------------------------------------------------ */
/* The version gate (add-ratings-and-autonomy task 4.1, UI half)       */
/* ------------------------------------------------------------------ */

describe('the version gate helpers', () => {
  test('gateStatusLabel names every per-case status in plain words', () => {
    expect(gateStatusLabel('pending')).toBe('waiting to run')
    expect(gateStatusLabel('running')).toBe('running')
    expect(gateStatusLabel('pass')).toBe('passed')
    expect(gateStatusLabel('fail')).toBe('failed')
  })

  test('gateStillRunning: pending and running keep the poll going; pass/fail/empty stop it', () => {
    expect(gateStillRunning([{ caseId: 'a', status: 'pending' }])).toBe(true)
    expect(gateStillRunning([{ caseId: 'a', status: 'running' }, { caseId: 'b', status: 'pass' }])).toBe(true)
    expect(gateStillRunning([{ caseId: 'a', status: 'pass' }, { caseId: 'b', status: 'fail', detail: 'x' }])).toBe(false)
    expect(gateStillRunning([])).toBe(false)
  })

  test('retireReasonError: the reason is required and non-empty (it is recorded)', () => {
    expect(retireReasonError('')).toBe('Give a reason — it is recorded with the retirement.')
    expect(retireReasonError('   ')).not.toBeNull()
    expect(retireReasonError('site no longer lists 2024')).toBeNull()
  })

  test('the pinned screen lines stay honest (the copy the section renders)', () => {
    expect(GATE_APPROVAL_BLOCKED_LINE).toBe('Approval unlocks when every saved case passes.')
    expect(GATE_PENDING_LINE).toContain('Checking the saved test cases')
    expect(RETIRE_STALE_LINE).toBe('This case was already retired.')
  })
})

describe('what a run does when something is off (add-ai-led-building 3.5)', () => {
  test('the default answers read as plain sentences', () => {
    const view = buildApprovalView({ ...readDoc, cases: { nothingFound: 'ask', several: 'ask' } })
    expect(view.standingLines).toEqual(['If I find nothing, I stop and ask you.', 'If several things match, I stop and ask you.'])
  })
  test('a workflow without answers says nothing about them', () => {
    expect(buildApprovalView({ ...readDoc, cases: undefined }).standingLines).toEqual([])
  })
})
