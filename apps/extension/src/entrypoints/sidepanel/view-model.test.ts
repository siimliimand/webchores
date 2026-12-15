/**
 * Pure view-model tests (task 4.12): snapshot → rows/sections mapping,
 * last-run formatting and ordering, and badge chips. No DOM, no chrome —
 * plain Node, per apps/extension/vitest.config.ts (component correctness
 * lands in e2e later).
 */

import { describe, expect, test } from 'vitest'
import type { RunState } from '@bwa/interpreter'
import type { SignInRequestStatus, StatusSnapshot, WorkflowStatusEntry } from '../../lib/protocol'
import type { QueueEntry, RunRecord } from '../../lib/stores'
import {
  autonomyLabel,
  formatRelativeTime,
  pickRatingRequestRow,
  statusLabel,
  toActiveRunView,
  toAwaySummaryView,
  toAutonomyHistoryRows,
  toBadgeChip,
  toExportWorkflowRows,
  toPendingQuestions,
  toQueuedRuns,
  toSignInRequestRows,
  toSiteByWorkflow,
  toWaitingRunsBySite,
  toWorkflowRows,
  type AutonomyHistoryData,
  type WorkflowRow,
} from './view-model'

const NOW = new Date('2026-03-01T12:00:00.000Z')

function run(overrides: Partial<RunState> = {}): RunState {
  return {
    runId: 'run-1',
    workflowId: 'wf-portal',
    occurrence: null,
    trigger: 'scheduled',
    status: 'running',
    stepIndex: 0,
    vars: {},
    resolvedInputs: {},
    restartCount: 0,
    startedAtDueRef: '2026-03-01T12:00:00.000Z',
    log: [],
    ...overrides,
  }
}

function version(overrides: Partial<WorkflowStatusEntry['versions'][number]> & { version: number }): WorkflowStatusEntry['versions'][number] {
  return {
    importedAt: '2026-02-01T09:00:00.000Z',
    approved: false,
    requestedOrigins: [],
    requestedOptionalPermissions: [],
    scheduled: false,
    active: false,
    ...overrides,
  }
}

function entry(overrides: Partial<WorkflowStatusEntry> = {}): WorkflowStatusEntry {
  return {
    id: 'wf-portal',
    name: 'Portal statements',
    activeVersion: null,
    versions: [version({ version: 1 })],
    ...overrides,
  }
}

function record(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    runId: 'run-1',
    workflowId: 'wf-portal',
    state: run(),
    recordedAt: '2026-03-01T11:55:00.000Z',
    ...overrides,
  }
}

function queue(overrides: Partial<QueueEntry> = {}): QueueEntry {
  return {
    runId: 'run-1',
    workflowId: 'wf-portal',
    version: 1,
    occurrence: null,
    trigger: 'scheduled',
    resolvedInputs: {},
    enqueuedAt: '2026-03-01T11:58:00.000Z',
    ...overrides,
  }
}

function request(overrides: Partial<SignInRequestStatus> = {}): SignInRequestStatus {
  return {
    site: 'portal.supplier.example',
    openedAt: '2026-03-01T11:40:00.000Z',
    waitingRunCount: 1,
    source: 'run',
    ...overrides,
  }
}

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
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
/* Workflow rows                                                       */
/* ------------------------------------------------------------------ */

describe('toWorkflowRows', () => {
  test('maps versions newest-first with badges and the newest unapproved version', () => {
    const snap = snapshot({
      workflows: [
        entry({
          activeVersion: 2,
          versions: [
            version({ version: 1, approved: true }),
            version({ version: 2, approved: true, scheduled: true, active: true }),
            version({ version: 3, approved: false }),
          ],
        }),
      ],
    })
    const rows = toWorkflowRows(snap, NOW)
    expect(rows).toHaveLength(1)
    const row = rows[0]
    expect(row?.versions.map((v) => v.version)).toEqual([3, 2, 1])
    expect(row?.newestUnapprovedVersion).toBe(3)
    const v2 = row?.versions.find((v) => v.version === 2)
    expect(v2?.badges).toEqual(['active', 'scheduled', 'approved'])
    const v1 = row?.versions.find((v) => v.version === 1)
    expect(v1?.badges).toEqual(['approved'])
    const v3 = row?.versions.find((v) => v.version === 3)
    expect(v3?.badges).toEqual([])
  })

  test('all-approved workflows have no Approve target (newestUnapprovedVersion null)', () => {
    const snap = snapshot({ workflows: [entry({ versions: [version({ version: 4, approved: true, active: true })] })] })
    const rows = toWorkflowRows(snap, NOW)
    expect(rows[0]?.newestUnapprovedVersion).toBeNull()
  })

  test('rows sort by name, then workflow id (stable ordering)', () => {
    const snap = snapshot({
      workflows: [
        entry({ id: 'b', name: 'Zeta report' }),
        entry({ id: 'a2', name: 'Alpha feed' }),
        entry({ id: 'a1', name: 'Alpha feed' }),
      ],
    })
    const rows = toWorkflowRows(snap, NOW)
    expect(rows.map((row) => row.workflowId)).toEqual(['a1', 'a2', 'b'])
  })

  test('last run renders status label + relative time; missing history renders null', () => {
    const snap = snapshot({
      workflows: [entry()],
      lastRunPerWorkflow: { 'wf-portal': record({ state: run({ status: 'succeeded' }), recordedAt: '2026-03-01T11:55:00.000Z' }) },
    })
    const row = toWorkflowRows(snap, NOW)[0]
    expect(row?.lastRun?.statusLabel).toBe('Succeeded')
    expect(row?.lastRun?.whenLabel).toBe('5 min ago')

    const empty = toWorkflowRows(snapshot({ workflows: [entry()] }), NOW)[0]
    expect(empty?.lastRun).toBeNull()
  })

  test('empty snapshot yields no rows', () => {
    expect(toWorkflowRows(snapshot(), NOW)).toEqual([])
  })

  test('the Watch block renders baseline date, last check and the latest new items (add-watch-workflows task 3.4)', () => {
    const snap = snapshot({
      workflows: [
        entry({
          watch: {
            baselineAt: '2026-02-26T08:00:00.000Z',
            lastCheckAt: '2026-03-01T11:55:00.000Z',
            latestNewItems: ['Street fair on Saturday', 'Water outage ended'],
            latestNewAt: '2026-03-01T11:55:00.000Z',
          },
        }),
      ],
    })
    const row = toWorkflowRows(snap, NOW)[0]
    expect(row?.watch?.baselineLabel).toBe('Baseline saved 3 d ago')
    expect(row?.watch?.lastCheckLabel).toBe('Last checked 5 min ago')
    expect(row?.watch?.latestNewItems).toEqual(['Street fair on Saturday', 'Water outage ended'])
    expect(row?.watch?.latestNewLabel).toBe('5 min ago')

    // No stored entry → no Watch block (the row renders exactly as before).
    const plain = toWorkflowRows(snapshot({ workflows: [entry()] }), NOW)[0]
    expect(plain?.watch).toBeUndefined()
  })

  test('the autonomy level and rating request pass through from the snapshot (add-ratings-and-autonomy)', () => {
    const snap = snapshot({
      workflows: [
        entry({ level: 3, ratingRequest: { runId: 'run-9', reason: 'flagged' } }),
        entry({ id: 'wf-trial', level: 0, ratingRequest: { runId: 'run-10', reason: 'trial-run' } }),
        entry({ id: 'wf-plain' }), // older literal: neither field
      ],
    })
    const rows = toWorkflowRows(snap, NOW)
    const byId = new Map(rows.map((row) => [row.workflowId, row]))
    expect(byId.get('wf-portal')?.level).toBe(3)
    expect(byId.get('wf-portal')?.ratingRequest).toEqual({ runId: 'run-9', reason: 'flagged' })
    expect(byId.get('wf-trial')?.level).toBe(0)
    expect(byId.get('wf-trial')?.ratingRequest).toEqual({ runId: 'run-10', reason: 'trial-run' })
    expect(byId.get('wf-plain')?.level).toBeUndefined()
    expect(byId.get('wf-plain')?.ratingRequest).toBeUndefined()
  })
})

describe('autonomyLabel (add-ratings-and-autonomy)', () => {
  test('the read-only ladder maps to its plain words', () => {
    expect(autonomyLabel(0)).toBe('On trial')
    expect(autonomyLabel(2)).toBe('Automatic')
    expect(autonomyLabel(3)).toBe('Quiet')
  })

  test('anything the ladder does not know falls back to the neutral label', () => {
    expect(autonomyLabel(undefined)).toBe('Autonomy')
    expect(autonomyLabel(1)).toBe('Autonomy') // reserved for write workflows
    expect(autonomyLabel(4)).toBe('Autonomy')
    expect(autonomyLabel(-1)).toBe('Autonomy')
  })
})

describe('formatRelativeTime + statusLabel', () => {
  test('buckets into just now / minutes / hours / days', () => {
    expect(formatRelativeTime('2026-03-01T11:59:50.000Z', NOW)).toBe('just now')
    expect(formatRelativeTime('2026-03-01T11:40:00.000Z', NOW)).toBe('20 min ago')
    expect(formatRelativeTime('2026-03-01T09:00:00.000Z', NOW)).toBe('3 h ago')
    expect(formatRelativeTime('2026-02-25T12:00:00.000Z', NOW)).toBe('4 d ago')
    expect(formatRelativeTime('not-a-date', NOW)).toBe('unknown time')
  })

  test('status labels use the run vocabulary', () => {
    expect(statusLabel('succeeded')).toBe('Succeeded')
    expect(statusLabel('failed-and-notified')).toBe('Failed')
    expect(statusLabel('sign-in-requested')).toBe('Waiting for sign-in')
    expect(statusLabel('ask-human')).toBe('Waiting for your answer')
    expect(statusLabel('expired-missed')).toBe('Missed')
    expect(statusLabel('skipped-superseded')).toBe('Superseded')
    expect(statusLabel('stopped-by-user')).toBe('Stopped by you')
  })
})

/* ------------------------------------------------------------------ */
/* Status sections                                                     */
/* ------------------------------------------------------------------ */

describe('a run on its workflow’s own row', () => {
  const row = (overrides: Parameters<typeof snapshot>[0]) => toWorkflowRows(snapshot({ workflows: [entry({ id: 'wf-portal' })], ...overrides }), NOW)[0]

  test('says what the run under way is doing', () => {
    expect(row({})?.runNow).toBeUndefined()
    expect(row({ activeRun: run({ workflowId: 'wf-portal', stepIndex: 2, status: 'running' }) })?.runNow).toMatchObject({ kind: 'running', text: expect.stringContaining('step 3') })
    expect(row({ activeRun: run({ workflowId: 'wf-other', status: 'running' }) })?.runNow).toBeUndefined()
    expect(row({ waitingRuns: [run({ workflowId: 'wf-portal', status: 'sign-in-requested' })] })?.runNow).toEqual({ kind: 'waiting', text: 'Waiting for you to sign in.' })
  })

  test('a workflow with a schedule says when it runs next', () => {
    expect(row({})?.schedule).toBeUndefined()
    const scheduled = entry({ id: 'wf-portal', trigger: { type: 'schedule', cron: '0 9 1 * *', timezone: 'UTC' } })
    expect(toWorkflowRows(snapshot({ workflows: [scheduled] }), NOW)[0]?.schedule?.text).toMatch(/^Runs by itself every month on day 1, at 09:00\. Next: Wed,? 1 Apr,? 09:00\.$/)
  })

  test('the last run says where the file is, or why it failed', () => {
    const last = (state: Parameters<typeof run>[0]) =>
      row({ lastRunPerWorkflow: { 'wf-portal': { runId: 'r1', workflowId: 'wf-portal', state: run(state), recordedAt: NOW.toISOString() } as RunRecord } })?.lastRun?.detail
    expect(last({ status: 'succeeded', log: [] })).toBeUndefined()
    expect(last({ status: 'succeeded', log: [{ stepId: 's1', status: 'passed', captureMethod: 'watch' }] as unknown as RunState['log'] })).toMatch(/The file is in your Downloads folder/)
    expect(last({ status: 'failed-and-notified', failure: { code: 'X', message: 'No button.' } as RunState['failure'] })).toBe('No button.')
  })
})

describe('toActiveRunView', () => {
  test('null when nothing runs', () => {
    expect(toActiveRunView(snapshot())).toBeNull()
  })

  test('resolves the workflow name and reports the 1-based step', () => {
    const snap = snapshot({
      workflows: [entry({ id: 'wf-portal', name: 'Portal statements' })],
      activeRun: run({ stepIndex: 2, status: 'running' }),
    })
    const view = toActiveRunView(snap)
    expect(view).toMatchObject({ workflowName: 'Portal statements', stepNumber: 3, stepTotal: null, status: 'running' })
  })

  test('falls back to the workflow id when the snapshot has no entry', () => {
    const snap = snapshot({ activeRun: run({ workflowId: 'wf-unknown' }) })
    expect(toActiveRunView(snap)?.workflowName).toBe('wf-unknown')
  })
})

describe('toPendingQuestions', () => {
  test('ask-human renders the waiting message as a question', () => {
    const snap = snapshot({
      workflows: [entry()],
      waitingRuns: [run({ status: 'ask-human', waiting: { reason: 'question', stepId: 'hold', sinceIso: '2026-03-01T11:00:00.000Z', message: 'Solve the captcha, then continue.' } })],
    })
    const questions = toPendingQuestions(snap)
    expect(questions).toHaveLength(1)
    expect(questions[0]).toMatchObject({ kind: 'question', message: 'Solve the captcha, then continue.', workflowName: 'Portal statements' })
  })

  test('sign-in waits render as "needs sign-in" entries with a sign-in message', () => {
    const snap = snapshot({ waitingRuns: [run({ status: 'sign-in-requested' })] })
    const questions = toPendingQuestions(snap)
    expect(questions[0]?.kind).toBe('sign-in')
    expect(questions[0]?.message).toContain('Sign in')
  })

  test('waiting order is preserved', () => {
    const snap = snapshot({
      waitingRuns: [run({ runId: 'a', status: 'ask-human' }), run({ runId: 'b', status: 'sign-in-requested' })],
    })
    expect(toPendingQuestions(snap).map((q) => q.runId)).toEqual(['a', 'b'])
  })
})

describe('toQueuedRuns', () => {
  test('preserves arrival order (FIFO) with names and enqueue time', () => {
    const snap = snapshot({
      workflows: [entry()],
      queuedRuns: [
        queue({ runId: 'first', enqueuedAt: '2026-03-01T11:58:00.000Z' }),
        queue({ runId: 'second', trigger: 'on-demand', enqueuedAt: '2026-03-01T11:59:00.000Z' }),
      ],
    })
    const queued = toQueuedRuns(snap, NOW)
    expect(queued.map((q) => q.runId)).toEqual(['first', 'second'])
    expect(queued[0]).toMatchObject({ workflowName: 'Portal statements', trigger: 'scheduled', enqueuedLabel: '2 min ago' })
    expect(queued[1]?.trigger).toBe('on-demand')
  })
})

/* ------------------------------------------------------------------ */
/* Sign-in requests (tasks 6.2 / 6.3)                                  */
/* ------------------------------------------------------------------ */

describe('toSignInRequestRows', () => {
  test('empty snapshot: not grouped, no rows', () => {
    const view = toSignInRequestRows([], NOW)
    expect(view).toMatchObject({ grouped: false, sites: [] })
  })

  test('one request: a single card, named for its site, run-source label', () => {
    const view = toSignInRequestRows([request()], NOW)
    expect(view.grouped).toBe(false)
    expect(view.heading).toBe('Sign in to portal.supplier.example')
    expect(view.sites).toEqual([
      {
        site: 'portal.supplier.example',
        openedAtLabel: '20 min ago',
        waitingRunCount: 1,
        sourceLabel: 'raised by a run',
        // add-waiting-run-stop: joined runs default to none (additive field).
        runs: [],
      },
    ])
  })

  test('TWO OR MORE requests group into one card ("N sites need you to sign in")', () => {
    const view = toSignInRequestRows(
      [request({ site: 'portal.supplier.example' }), request({ site: 'mail.corp.example' })],
      NOW,
    )
    expect(view.grouped).toBe(true)
    expect(view.heading).toBe('2 sites need you to sign in')
    expect(view.sites.map((row) => row.site)).toEqual(['portal.supplier.example', 'mail.corp.example'])
  })

  test('rows render OLDEST FIRST regardless of the snapshot order; ties keep snapshot order', () => {
    const view = toSignInRequestRows(
      [
        // newest first in the input — the view must still sort oldest first
        request({ site: 'late.example', openedAt: '2026-03-01T11:55:00.000Z', source: 'early-check' }),
        // equal timestamps: the EARLIER INPUT position wins (stable sort)
        request({ site: 'tie-first.example', openedAt: '2026-03-01T11:30:00.000Z' }),
        request({ site: 'tie-second.example', openedAt: '2026-03-01T11:30:00.000Z' }),
      ],
      NOW,
    )
    expect(view.sites.map((row) => row.site)).toEqual(['tie-first.example', 'tie-second.example', 'late.example'])
    expect(view.sites[2]?.sourceLabel).toBe('raised by the morning session check')
    expect(view.sites[2]?.openedAtLabel).toBe('5 min ago')
  })

  test('an unparseable openedAt renders "unknown time" and sorts as the oldest (needs attention longest)', () => {
    const view = toSignInRequestRows(
      [request({ site: 'known.example', openedAt: '2026-03-01T11:55:00.000Z' }), request({ site: 'broken.example', openedAt: 'nope' })],
      NOW,
    )
    expect(view.sites.map((row) => row.site)).toEqual(['broken.example', 'known.example'])
    expect(view.sites[0]?.openedAtLabel).toBe('unknown time')
  })

  test('waitingRunCount passes through unchanged (the card reports it per site)', () => {
    const view = toSignInRequestRows([request({ waitingRunCount: 3 })], NOW)
    expect(view.sites[0]?.waitingRunCount).toBe(3)
  })

  test('runsBySite joins the joined waiting runs onto their site row (add-waiting-run-stop)', () => {
    const view = toSignInRequestRows([request()], NOW, {
      'portal.supplier.example': [
        { runId: 'run-a', workflowName: 'Portal statements' },
        { runId: 'run-b', workflowName: 'Portal invoices' },
      ],
    })
    expect(view.sites[0]?.runs).toEqual([
      { runId: 'run-a', workflowName: 'Portal statements' },
      { runId: 'run-b', workflowName: 'Portal invoices' },
    ])
  })

  test('a site without joined runs renders none (defaults to an empty list)', () => {
    const view = toSignInRequestRows([request({ site: 'lonely.example' })], NOW, {
      'portal.supplier.example': [{ runId: 'run-a', workflowName: 'X' }],
    })
    expect(view.sites[0]?.runs).toEqual([])
  })
})

describe('toWaitingRunsBySite (add-waiting-run-stop)', () => {
  test('sign-in-waiting runs join by their workflow\'s primary site, named', () => {
    const snap = snapshot({
      workflows: [
        entry({
          id: 'wf-portal',
          name: 'Portal statements',
          activeVersion: 1,
          versions: [version({ version: 1, approved: true, active: true, requestedOrigins: ['*://*.portal.supplier.example/*'] })],
        }),
        entry({
          id: 'wf-mail',
          name: 'Mail fetch',
          activeVersion: 1,
          versions: [version({ version: 1, approved: true, active: true, requestedOrigins: ['*://*.mail.corp.example/*'] })],
        }),
      ],
      waitingRuns: [
        run({ runId: 'run-a', workflowId: 'wf-portal', status: 'sign-in-requested', waiting: { reason: 'sign-in', stepId: 's1', sinceIso: '2026-03-01T11:50:00.000Z' } }),
        run({ runId: 'run-b', workflowId: 'wf-portal', status: 'sign-in-requested', waiting: { reason: 'sign-in', stepId: 's1', sinceIso: '2026-03-01T11:51:00.000Z' } }),
        run({ runId: 'run-c', workflowId: 'wf-mail', status: 'sign-in-requested', waiting: { reason: 'sign-in', stepId: 's1', sinceIso: '2026-03-01T11:52:00.000Z' } }),
      ],
      signInRequests: [request({ waitingRunCount: 2 })],
    })
    expect(toWaitingRunsBySite(snap)).toEqual({
      'portal.supplier.example': [
        { runId: 'run-a', workflowName: 'Portal statements' },
        { runId: 'run-b', workflowName: 'Portal statements' },
      ],
      'mail.corp.example': [{ runId: 'run-c', workflowName: 'Mail fetch' }],
    })
  })

  test('ask-human runs and unknown-site runs are not joined (no request to stop from)', () => {
    const snap = snapshot({
      workflows: [],
      waitingRuns: [
        run({ runId: 'run-q', workflowId: 'wf-portal', status: 'ask-human', waiting: { reason: 'question', stepId: 's1', sinceIso: '2026-03-01T11:50:00.000Z' } }),
        run({ runId: 'run-x', workflowId: 'wf-unknown', status: 'sign-in-requested', waiting: { reason: 'sign-in', stepId: 's1', sinceIso: '2026-03-01T11:51:00.000Z' } }),
      ],
    })
    expect(toWaitingRunsBySite(snap)).toEqual({})
  })
})

describe('toSiteByWorkflow', () => {
  test('the ACTIVE version\'s first approval origin names the primary site', () => {
    const snap = snapshot({
      workflows: [
        entry({
          id: 'wf-portal',
          activeVersion: 2,
          versions: [
            version({ version: 1, approved: true, requestedOrigins: ['*://*.old.example/*'] }),
            version({ version: 2, approved: true, active: true, requestedOrigins: ['*://*.portal.supplier.example/*', '*://*.cdn.example/*'] }),
          ],
        }),
      ],
    })
    expect(toSiteByWorkflow(snap)).toEqual({ 'wf-portal': 'portal.supplier.example' })
  })

  test('per-scheme approval origins (the recorded shape since Chrome 158) parse the same way', () => {
    // computeApprovalRequest emits one http + one https pattern per domain
    // (lib/approval.ts); the first declared domain still comes first, so the
    // primary site is derivable without the document.
    const snap = snapshot({
      workflows: [
        entry({
          id: 'wf-portal',
          activeVersion: 1,
          versions: [
            version({
              version: 1,
              approved: true,
              active: true,
              requestedOrigins: ['http://*.portal.supplier.example/*', 'https://*.portal.supplier.example/*'],
            }),
          ],
        }),
      ],
    })
    expect(toSiteByWorkflow(snap)).toEqual({ 'wf-portal': 'portal.supplier.example' })
  })

  test('without an active version, the NEWEST version decides', () => {
    const snap = snapshot({
      workflows: [
        entry({
          id: 'wf-portal',
          versions: [
            version({ version: 1, approved: true, requestedOrigins: ['*://*.newest.example/*'] }),
            version({ version: 2, requestedOrigins: ['*://*.newest.example/*'] }),
          ],
        }),
      ],
    })
    expect(toSiteByWorkflow(snap)).toEqual({ 'wf-portal': 'newest.example' })
  })

  test('no versions or non-match-pattern origins leave the workflow unnamed', () => {
    const snap = snapshot({
      workflows: [
        entry({ id: 'wf-empty', versions: [] }),
        entry({ id: 'wf-weird', versions: [version({ version: 1, requestedOrigins: ['https://odd.example/'] })] }),
      ],
    })
    expect(toSiteByWorkflow(snap)).toEqual({})
  })

  test('an empty snapshot yields an empty map', () => {
    expect(toSiteByWorkflow(snapshot())).toEqual({})
  })
})

describe('toPendingQuestions joined-request hints (task 6.2)', () => {
  const siteByWorkflow = { 'wf-portal': 'portal.supplier.example' }

  test('a sign-in wait whose site has an open request is marked joined', () => {
    const snap = snapshot({
      workflows: [entry()],
      waitingRuns: [run({ status: 'sign-in-requested' })],
      signInRequests: [request({ site: 'portal.supplier.example' })],
    })
    const questions = toPendingQuestions(snap, siteByWorkflow)
    expect(questions[0]).toMatchObject({
      kind: 'sign-in',
      site: 'portal.supplier.example',
      joinedRequest: true,
    })
  })

  test('a sign-in wait for a site WITHOUT an open request is not joined (but still names its site)', () => {
    const snap = snapshot({
      workflows: [entry()],
      waitingRuns: [run({ status: 'sign-in-requested' })],
      signInRequests: [request({ site: 'other.example' })],
    })
    const questions = toPendingQuestions(snap, siteByWorkflow)
    expect(questions[0]).toMatchObject({ site: 'portal.supplier.example', joinedRequest: false })
  })

  test('an unnamed site stays null and never joins', () => {
    const snap = snapshot({
      waitingRuns: [run({ status: 'sign-in-requested' })],
      signInRequests: [request()],
    })
    const questions = toPendingQuestions(snap, {})
    expect(questions[0]).toMatchObject({ site: null, joinedRequest: false })
  })

  test('plain questions annotate the site but never count as joined', () => {
    const snap = snapshot({
      workflows: [entry()],
      waitingRuns: [run({ status: 'ask-human' })],
      signInRequests: [request()],
    })
    const questions = toPendingQuestions(snap, siteByWorkflow)
    expect(questions[0]).toMatchObject({ kind: 'question', site: 'portal.supplier.example', joinedRequest: false })
  })

  test('the site map is optional (existing one-argument calls keep working)', () => {
    const snap = snapshot({ waitingRuns: [run({ status: 'sign-in-requested' })] })
    expect(toPendingQuestions(snap)[0]?.site).toBeNull()
  })
})

describe('toPendingQuestions repair rows (add-repair-flow tasks 3.5/3.6)', () => {
  /** A page-changed wait as the interpreter parks it (runState.ts task 1.2). */
  function pageChangedRun(overrides: Partial<RunState> = {}): RunState {
    return run({
      status: 'ask-human',
      waiting: { reason: 'page-changed', stepId: 's3', sinceIso: '2026-03-01T11:00:00.000Z', message: 'No locator matched an element.' },
      failure: { code: 'LOCATOR_MISS', stepId: 's3', message: 'No locator matched an element.', pageChanged: 'not-found' },
      ...overrides,
    })
  }

  test('a page-changed wait is a repair row carrying workflowId, kind and step', () => {
    const snap = snapshot({
      workflows: [entry()],
      waitingRuns: [pageChangedRun()],
    })
    const questions = toPendingQuestions(snap)
    expect(questions).toHaveLength(1)
    expect(questions[0]).toMatchObject({
      runId: 'run-1',
      workflowId: 'wf-portal',
      workflowName: 'Portal statements',
      kind: 'repair',
      message: 'No locator matched an element.',
      repairKind: 'not-found',
      repairStepId: 's3',
      joinedRequest: false,
    })
  })

  test('a watch workflow with a list-missing wait produces the repair row (task 3.6)', () => {
    const snap = snapshot({
      workflows: [entry({ name: 'New invoices watch' })],
      waitingRuns: [
        pageChangedRun({
          runId: 'run-watch',
          workflowId: 'wf-portal',
          failure: { code: 'BROKEN_PAGE', stepId: 'compare', message: 'the watch list container is gone', pageChanged: 'list-missing' },
        }),
      ],
    })
    const questions = toPendingQuestions(snap)
    expect(questions[0]).toMatchObject({
      runId: 'run-watch',
      kind: 'repair',
      repairKind: 'list-missing',
      repairStepId: 's3',
      workflowName: 'New invoices watch',
    })
  })

  test('an ambiguous wait carries its kind; the generic message backs the missing one', () => {
    const snap = snapshot({
      waitingRuns: [
        pageChangedRun({
          waiting: { reason: 'page-changed', stepId: 's3', sinceIso: '2026-03-01T11:00:00.000Z', message: 'several elements matched' },
          failure: { code: 'AMBIGUOUS_MATCH', stepId: 's3', message: 'several elements matched', pageChanged: 'ambiguous' },
        }),
        pageChangedRun({
          runId: 'run-2',
          waiting: { reason: 'page-changed', stepId: 's4', sinceIso: '2026-03-01T11:00:00.000Z' },
          failure: undefined,
        }),
      ],
    })
    const questions = toPendingQuestions(snap)
    expect(questions[0]).toMatchObject({ kind: 'repair', repairKind: 'ambiguous', message: 'several elements matched' })
    // No classified kind in the snapshot → the generic line, no kind field.
    expect(questions[1]).toMatchObject({ kind: 'repair', message: 'A step no longer matches the page — the run waits for a repair.' })
    expect(questions[1]?.repairKind).toBeUndefined()
    expect(questions[1]?.repairStepId).toBe('s4')
  })

  test('a plain ask-human question stays a question (page-changed is the only repairable reason)', () => {
    const snap = snapshot({
      waitingRuns: [run({ status: 'ask-human', waiting: { reason: 'question', stepId: 's2', sinceIso: '2026-03-01T11:00:00.000Z', message: 'Solve the captcha, then continue.' } })],
    })
    expect(toPendingQuestions(snap)[0]).toMatchObject({ kind: 'question' })
  })
})

/* ------------------------------------------------------------------ */
/* Badge strip                                                         */
/* ------------------------------------------------------------------ */

describe('toBadgeChip', () => {
  test('idle: gray dot, no text', () => {
    const chip = toBadgeChip(snapshot())
    expect(chip).toMatchObject({ kind: 'idle', label: 'Idle', text: null, color: null })
  })

  test('running: blue', () => {
    const chip = toBadgeChip(snapshot({ activeRun: run() }))
    expect(chip.kind).toBe('running')
    expect(chip.label).toBe('Running')
    expect(chip.color).toBe('#1a73e8')
    expect(chip.text).toBe('▶')
  })

  test('needs-signin: yellow !', () => {
    const chip = toBadgeChip(snapshot({ waitingRuns: [run({ status: 'sign-in-requested' })] }))
    expect(chip.kind).toBe('needs-signin')
    expect(chip.color).toBe('#f9ab00')
    expect(chip.text).toBe('!')
  })

  test('needs-attention (held or ask-human) outranks the others', () => {
    const held = toBadgeChip(snapshot({ held: true }))
    expect(held.kind).toBe('needs-attention')
    expect(held.color).toBe('#d93025')
    const asked = toBadgeChip(
      snapshot({ activeRun: run(), waitingRuns: [run({ status: 'ask-human' })] }),
    )
    expect(asked.kind).toBe('needs-attention')
  })

  test('the background-reported badge text/title win over the derivation', () => {
    const chip = toBadgeChip(
      snapshot({ badge: { text: '2', color: '#d93025', title: 'Two runs need attention' } }),
    )
    expect(chip.text).toBe('2')
    expect(chip.title).toBe('Two runs need attention')
  })

  test('an unopened away summary derives the away dot; a seen one does not (task 2.3)', () => {
    const unseen = toBadgeChip(snapshot({ awaySummary: { generatedAt: NOW.toISOString(), items: [], seen: false } }))
    expect(unseen.kind).toBe('away')
    expect(unseen.label).toBe('Away summary')
    expect(unseen.text).toBe('•')

    const seen = toBadgeChip(snapshot({ awaySummary: { generatedAt: NOW.toISOString(), items: [], seen: true } }))
    expect(seen.kind).toBe('idle')
  })
})

/* ------------------------------------------------------------------ */
/* Away summary view (task 2.3)                                        */
/* ------------------------------------------------------------------ */

describe('toAwaySummaryView', () => {
  test('counts the three kinds and maps each item to a row', () => {
    const view = toAwaySummaryView(
      {
        generatedAt: '2026-03-01T09:00:00.000Z',
        seen: false,
        items: [
          { kind: 'ran-late', workflowId: 'wf-a', workflowName: 'Weekly report', runId: 'run-1', dueTimeIso: '2026-02-27T08:00:00.000Z' },
          { kind: 'superseded', workflowId: 'wf-a', workflowName: 'Weekly report', runId: 'run-2', dueTimeIso: '2026-02-28T08:00:00.000Z' },
          { kind: 'expired', workflowId: 'wf-b', workflowName: 'Monthly statement', runId: 'run-3', dueTimeIso: '2026-02-26T08:00:00.000Z' },
        ],
      },
      NOW,
    )
    expect(view.counts).toEqual([
      { label: 'ran late', count: 1 },
      { label: 'skipped as superseded', count: 1 },
      { label: 'expired', count: 1 },
    ])
    expect(view.countsLabel).toBe('1 ran late · 1 skipped as superseded · 1 expired')
    expect(view.items[0]).toMatchObject({ kindLabel: 'ran late', runId: 'run-1', workflowName: 'Weekly report', dueLabel: '2 d ago' })
    expect(view.items[2]).toMatchObject({ kindLabel: 'expired', runId: 'run-3', workflowName: 'Monthly statement' })
  })

  test('zero counts still render all three labels', () => {
    const view = toAwaySummaryView({ generatedAt: NOW.toISOString(), items: [], seen: false }, NOW)
    expect(view.countsLabel).toBe('0 ran late · 0 skipped as superseded · 0 expired')
    expect(view.items).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Export rows (task 1.3 of add-store-thin-build)                      */
/* ------------------------------------------------------------------ */

describe('toExportWorkflowRows', () => {
  test('prefers the ACTIVE version, falls back to the newest when none is active', () => {
    const rows = toWorkflowRows(
      snapshot({
        workflows: [
          entry({ id: 'wf_active', name: 'Active one', activeVersion: 1, versions: [version({ version: 2 }), version({ version: 1, active: true })] }),
          entry({ id: 'wf_draft', name: 'Fresh draft', versions: [version({ version: 3 }), version({ version: 2 })] }),
        ],
      }),
      NOW,
    )
    const exportRows = toExportWorkflowRows(rows)
    expect(exportRows).toEqual([
      // The active v1 exports, not the newer unapproved v2.
      { workflowId: 'wf_active', name: 'Active one', version: 1 },
      // Nothing active (fresh import) → the newest version exports.
      { workflowId: 'wf_draft', name: 'Fresh draft', version: 3 },
    ])
  })

  test('a workflow without versions is skipped (nothing to export)', () => {
    const rows = toWorkflowRows(snapshot({ workflows: [entry({ versions: [] })] }), NOW)
    expect(toExportWorkflowRows(rows)).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Paused schedules + device notices (tasks 3.3/5.2)                    */
/* ------------------------------------------------------------------ */

import { toDeviceNoticeRows, type DeviceNoticeRow } from './view-model'
import type { DeviceNotice } from '../../lib/protocol'

describe('toWorkflowRows paused + notice flags', () => {
  test('schedulePaused and successNotices map onto the row (absent = false)', () => {
    const snap = snapshot({
      workflows: [
        entry({ schedulePaused: true, successNotices: true }),
        entry({ id: 'wf_b', name: 'Z-last' }),
      ],
    })
    const rows = toWorkflowRows(snap, NOW)
    expect(rows[0]?.schedulePaused).toBe(true)
    expect(rows[0]?.successNotices).toBe(true)
    expect(rows[1]?.schedulePaused).toBe(false)
    expect(rows[1]?.successNotices).toBe(false)
  })
})

describe('toDeviceNoticeRows', () => {
  test('maps the notices oldest-first with relative times; undefined reads as empty', () => {
    const notices: DeviceNotice[] = [
      { id: 'withdrawn:wf_a', kind: 'withdrawn', workflowId: 'wf_a', workflowName: 'Daily report', text: '“Daily report” is now scheduled on another device — its schedule was disabled here.', at: '2026-01-01T10:00:00.000Z' },
      { id: 'schedule-paused:wf_b', kind: 'schedule-paused', workflowId: 'wf_b', workflowName: 'Monthly statement', text: '“Monthly statement” failed and its schedule is paused — no more runs until you resume it on the workflow’s page.', at: '2026-01-01T10:30:00.000Z' },
    ]
    const rows: DeviceNoticeRow[] = toDeviceNoticeRows(notices, NOW)
    expect(rows.map((row) => row.kind)).toEqual(['withdrawn', 'schedule-paused'])
    expect(rows[0]).toMatchObject({ workflowId: 'wf_a', workflowName: 'Daily report', whenLabel: '59 d ago' })
    expect(rows[1]?.whenLabel).toBe('59 d ago')
    expect(toDeviceNoticeRows(undefined, NOW)).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* Version history (add-version-history-and-diff tasks 2.1–2.4)         */
/* ------------------------------------------------------------------ */

import { SCHEMA_VERSION, type WorkflowDocument } from '@bwa/workflow-schema'
import type { ApprovalRecord, ChangeLogEntry, WorkflowRecord } from '../../lib/stores'
import {
  approvalBaselineFor,
  buildApprovalDiff,
  lastApprovedVersionOf,
  planRestore,
  toVersionHistoryRows,
} from './view-model'

function diffDoc(version: number, overrides: Partial<WorkflowDocument> = {}): WorkflowDocument {
  return {
    id: 'wf-portal',
    schema: SCHEMA_VERSION,
    version,
    name: 'Portal statements',
    kind: 'fetch',
    permissions: { domains: ['portal.supplier.example'], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'click', effect: 'read', target: { locators: ['role=button[name=Search]'] }, expect: {} },
    ],
    ...overrides,
  }
}

function approvalAt(approvedAt: string): ApprovalRecord {
  return { approvedAt, requestedOrigins: [], requestedOptionalPermissions: [] }
}

function historyRecord(overrides: Partial<WorkflowRecord> = {}): WorkflowRecord {
  return {
    id: 'wf-portal',
    name: 'Portal statements',
    versions: {},
    approvals: {},
    changeLog: [],
    ...overrides,
  }
}

describe('lastApprovedVersionOf', () => {
  test('returns the LAST version approved on this device — max approvedAt, not the previous number (design decision 5)', () => {
    const record = historyRecord({
      approvals: {
        1: approvalAt('2026-02-01T09:00:00.000Z'),
        3: approvalAt('2026-03-01T10:00:00.000Z'),
        4: approvalAt('2026-02-15T10:00:00.000Z'),
      },
    })
    expect(lastApprovedVersionOf(record)).toBe(3)
  })

  test('ties on approvedAt resolve to the higher version', () => {
    const record = historyRecord({
      approvals: {
        2: approvalAt('2026-03-01T10:00:00.000Z'),
        3: approvalAt('2026-03-01T10:00:00.000Z'),
      },
    })
    expect(lastApprovedVersionOf(record)).toBe(3)
  })

  test('no approvals on this device → undefined (a restored backup shows no diff)', () => {
    expect(lastApprovedVersionOf(historyRecord())).toBeUndefined()
  })
})

describe('approvalBaselineFor', () => {
  test('pairs the baseline version with its stored document', () => {
    const record = historyRecord({
      versions: {
        2: { doc: diffDoc(2), importedAt: '2026-02-01T09:00:00.000Z' },
        4: { doc: diffDoc(4), importedAt: '2026-03-01T09:00:00.000Z' },
      },
      approvals: { 2: approvalAt('2026-02-01T09:00:00.000Z') },
    })
    const baseline = approvalBaselineFor(record, 4)
    expect(baseline).toEqual({ version: 2, doc: diffDoc(2) })
  })

  test('undefined when there is no prior approval or the baseline IS the version being approved', () => {
    const record = historyRecord({ versions: { 2: { doc: diffDoc(2), importedAt: '2026-02-01T09:00:00.000Z' } } })
    expect(approvalBaselineFor(record, 2)).toBeUndefined()
    const approved = { ...record, approvals: { 2: approvalAt('2026-02-01T09:00:00.000Z') } }
    expect(approvalBaselineFor(approved, 2)).toBeUndefined()
  })
})

describe('buildApprovalDiff', () => {
  test('a locator-only change is exactly one row naming the target way', () => {
    const baseline = { version: 2, doc: diffDoc(2) }
    const doc = diffDoc(3, {
      steps: [{ id: 's1', type: 'click', effect: 'read', target: { locators: ['role=button[name=Open menu]'] }, expect: {} }],
    })
    const view = buildApprovalDiff(doc, baseline)
    expect(view.baselineVersion).toBe(2)
    expect(view.changes).toHaveLength(1)
    expect(view.changes[0]?.sentence).toBe('The way step 1 finds its target changed.')
    expect(view.changes[0]?.warning).toBe(false)
  })

  test('identical documents (apart from the version number) produce an empty diff — the section stays hidden', () => {
    const view = buildApprovalDiff(diffDoc(3), { version: 2, doc: diffDoc(2) })
    expect(view.changes).toEqual([])
  })

  test('warnings lead: a site addition sorts before the rest, as diffWorkflows ordered it', () => {
    const baseline = { version: 2, doc: diffDoc(2) }
    const doc = diffDoc(3, {
      permissions: { domains: ['portal.supplier.example', 'reports.supplier.example'], writes: false },
      steps: [{ id: 's1', type: 'click', effect: 'read', target: { locators: ['role=button[name=Search]'] }, expect: { textVisible: 'Statements' } }],
    })
    const view = buildApprovalDiff(doc, baseline)
    expect(view.changes.map((row) => row.change.kind)).toEqual(['site-added', 'step-changed'])
    expect(view.changes[0]?.warning).toBe(true)
    expect(view.changes[0]?.sentence).toBe('It may now also open "reports.supplier.example".')
    expect(view.changes[1]?.warning).toBe(false)
  })
})

describe('planRestore', () => {
  test('an approved version restores; an unapproved one needs its approval screen', () => {
    const record = historyRecord({ approvals: { 2: approvalAt('2026-03-01T10:00:00.000Z') } })
    expect(planRestore(record, 2)).toBe('restore')
    expect(planRestore(record, 3)).toBe('needs-approval')
  })
})

describe('toVersionHistoryRows', () => {
  function changeLog(version: number, kind: ChangeLogEntry['kind'], at: string): ChangeLogEntry {
    return { at, kind, version }
  }

  const record = historyRecord({
    versions: {
      2: { doc: diffDoc(2), importedAt: '2026-03-01T11:58:00.000Z' },
      3: { doc: diffDoc(3, { changeNote: 'Point the search button at the new menu.' }), importedAt: '2026-03-01T11:59:00.000Z' },
    },
    approvals: { 2: approvalAt('2026-03-01T11:58:30.000Z') },
    activeVersion: 2,
    changeLog: [
      changeLog(2, 'imported', '2026-03-01T11:58:00.000Z'),
      changeLog(3, 'imported', '2026-03-01T11:59:00.000Z'),
      changeLog(2, 'approved', '2026-03-01T11:58:30.000Z'),
      changeLog(2, 'scheduled', '2026-03-01T11:59:30.000Z'),
    ],
  })

  test('rows are newest-first with note, approval state and relative labels', () => {
    const rows = toVersionHistoryRows(record, NOW)
    expect(rows.map((row) => row.version)).toEqual([3, 2])
    expect(rows[0]).toMatchObject({
      note: 'Point the search button at the new menu.',
      approved: false,
      approvedLabel: null,
      active: false,
      importedLabel: '1 min ago',
    })
    expect(rows[1]).toMatchObject({
      note: null,
      approved: true,
      approvedLabel: '2 min ago',
      active: true,
      importedLabel: '2 min ago',
    })
  })

  test('change-log entries are filtered per version, in log order', () => {
    const rows = toVersionHistoryRows(record, NOW)
    expect(rows[1]?.changes.map((entry) => entry.kind)).toEqual(['imported', 'approved', 'scheduled'])
    expect(rows[1]?.changes[2]).toMatchObject({ kind: 'scheduled', detail: null, whenLabel: 'just now' })
    expect(rows[0]?.changes.map((entry) => entry.kind)).toEqual(['imported'])
  })
})

/* ------------------------------------------------------------------ */
/* add-ratings-and-autonomy (tasks 3.1 / 6.1): the rating-sheet pick   */
/* and the "Autonomy & ratings" history rows                           */
/* ------------------------------------------------------------------ */

describe('pickRatingRequestRow (add-ratings-and-autonomy task 3.1)', () => {
  function row(workflowId: string, runId: string): WorkflowRow {
    return {
      workflowId,
      name: workflowId,
      versions: [],
      newestUnapprovedVersion: null,
      lastRun: null,
      schedulePaused: false,
      successNotices: false,
      ratingRequest: { runId, reason: 'trial-run' },
    }
  }

  test('picks the row whose last run is the MOST RECENT (one sheet at a time)', () => {
    const a = row('wf-a', 'run-a')
    const b = row('wf-b', 'run-b')
    const lastRunByWorkflow = {
      'wf-a': record({ recordedAt: '2026-03-01T11:00:00.000Z' }),
      'wf-b': record({ recordedAt: '2026-03-01T11:58:00.000Z' }),
    }
    expect(pickRatingRequestRow([a, b], lastRunByWorkflow)).toBe(b)
    expect(pickRatingRequestRow([b, a], lastRunByWorkflow)).toBe(b)
  })

  test('rows without a ratingRequest never win; undated runs sort OLDEST (order breaks ties)', () => {
    const dated = row('wf-dated', 'run-d')
    const plain = { ...dated, workflowId: 'wf-plain', ratingRequest: undefined }
    const lastRunByWorkflow = { 'wf-dated': record({ recordedAt: '2026-03-01T11:00:00.000Z' }) }
    expect(pickRatingRequestRow([plain, dated], lastRunByWorkflow)).toBe(dated)
    // Two undated requests: neither can beat the other, list order wins.
    const first = row('wf-first', 'run-1')
    const second = row('wf-second', 'run-2')
    expect(pickRatingRequestRow([first, second], {})).toBe(first)
    expect(pickRatingRequestRow([], {})).toBeUndefined()
  })
})

describe('toAutonomyHistoryRows (add-ratings-and-autonomy task 6.1)', () => {
  const history: AutonomyHistoryData = {
    events: [
      { at: '2026-02-20T10:00:00.000Z', kind: 'promote', from: 0, to: 2, reason: 'two clean trial runs' },
      { at: '2026-02-25T10:00:00.000Z', kind: 'flag-demote', from: 2, to: 0, reason: 'flag on run run-9' },
    ],
    ratings: [{ runId: 'run-9', workflowId: 'wf-portal', version: 2, verdict: 'needs-fix' as const, note: 'wrong column', at: '2026-02-25T10:05:00.000Z' }],
    cases: [
      {
        id: 'run-9:needs-fix',
        workflowId: 'wf-portal',
        runId: 'run-9',
        version: 2,
        createdAt: '2026-02-25T10:05:00.000Z',
        dueTimeIso: null,
        origin: 'needs-fix' as const,
        problem: 'the wrong column was read',
        inputs: {},
        outcome: { status: 'succeeded' },
        expect: { mustSucceed: true },
        active: false,
        retiredAt: '2026-02-26T09:00:00.000Z',
        retiredReason: 'site no longer lists 2024',
      },
    ],
    caseResults: [{ caseId: 'run-9:needs-fix', version: 4, status: 'fail' as const, detail: 'the replay did not succeed', at: '2026-02-27T09:00:00.000Z' }],
  }

  test('interleaves events, ratings, retirements and case results NEWEST first', () => {
    const rows = toAutonomyHistoryRows(history, NOW)
    expect(rows.map((row) => row.kindLabel)).toEqual(['Replay failed', 'Case retired', 'Rated', 'Flagged', 'Promoted'])
    // The promotion names the from → to levels and the engine's reason verbatim.
    expect(rows.at(-1)).toMatchObject({ text: 'Level 0 → 2 — two clean trial runs', whenLabel: '9 d ago' })
    // The rating names the verdict and the note.
    expect(rows[2]?.text).toContain('needs a fix')
    expect(rows[2]?.text).toContain('wrong column')
    // The retirement carries the recorded reason.
    expect(rows[1]?.text).toContain('site no longer lists 2024')
    // The fail's detail renders verbatim.
    expect(rows[0]?.text).toContain('the replay did not succeed')
  })

  test('an empty history yields no rows (the section shows its honest empty line)', () => {
    expect(toAutonomyHistoryRows({ events: [], ratings: [], cases: [], caseResults: [] }, NOW)).toEqual([])
  })
})
