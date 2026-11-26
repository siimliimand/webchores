/**
 * Pure view-model tests (task 4.12 + the import gating of 4.4): snapshot →
 * rows/sections mapping, last-run formatting and ordering, badge chips and
 * the dev-flag gating decision. No DOM, no chrome — plain Node, per
 * apps/extension/vitest.config.ts (component correctness lands in e2e later).
 */

import { describe, expect, test } from 'vitest'
import type { RunState } from '@bwa/interpreter'
import type { StatusSnapshot, WorkflowStatusEntry } from '../../lib/protocol'
import type { QueueEntry, RunRecord } from '../../lib/stores'
import {
  formatRelativeTime,
  isImportEnabled,
  statusLabel,
  toActiveRunView,
  toBadgeChip,
  toPendingQuestions,
  toQueuedRuns,
  toWorkflowRows,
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

function snapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    workflows: [],
    activeRun: null,
    signInRequests: [],
    waitingRuns: [],
    queuedRuns: [],
    held: false,
    lastRunPerWorkflow: {},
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
    expect(statusLabel('stopped-by-user')).toBe('Stopped by you')
  })
})

/* ------------------------------------------------------------------ */
/* Status sections                                                     */
/* ------------------------------------------------------------------ */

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
})

/* ------------------------------------------------------------------ */
/* File-import gating (task 4.4)                                       */
/* ------------------------------------------------------------------ */

describe('isImportEnabled', () => {
  test('enabled only when the background-owned flag is exactly true', () => {
    expect(isImportEnabled({ importWorkflowFile: true })).toBe(true)
  })

  test('disabled for missing, empty or falsy flags (unreachable store reads as off)', () => {
    expect(isImportEnabled(null)).toBe(false)
    expect(isImportEnabled(undefined)).toBe(false)
    expect(isImportEnabled({})).toBe(false)
    expect(isImportEnabled({ importWorkflowFile: false })).toBe(false)
  })
})
