/** The pages' pure decisions (decision 035): tab marks, card wording, what waits for a review. */

import { describe, expect, test } from 'vitest'
import type { DeliveryStatus, StatusSnapshot } from '../../lib/protocol'
import { accountNeedsLook, needsYouCount, tabOf, toRecentResults, versionToReview, workflowState } from './page-logic'
import type { VersionRow, WorkflowRow } from './view-model'

const version = (n: number, flags: Partial<VersionRow> = {}): VersionRow => ({ version: n, approved: false, scheduled: false, active: false, badges: [], ...flags })
const inUse = version(1, { approved: true, active: true })

const row = (overrides: Partial<WorkflowRow> = {}): WorkflowRow => ({
  workflowId: 'wf',
  name: 'Invoices',
  versions: [inUse],
  newestUnapprovedVersion: null,
  lastRun: null,
  schedulePaused: false,
  successNotices: false,
  ...overrides,
})

const schedule = { trigger: { type: 'schedule', cron: '0 9 * * *', timezone: 'UTC' } as never, text: 'Runs by itself every day at 09:00.' }
const failed = { status: 'failed-and-notified' as const, statusLabel: 'Failed', whenLabel: 'just now' }

describe('workflowState', () => {
  test('says the most urgent thing only', () => {
    expect(workflowState(row()).tone).toBe('idle')
    expect(workflowState(row({ schedule }))).toEqual({ tone: 'ok', text: 'On schedule' })
    expect(workflowState(row({ schedule, lastRun: failed })).text).toBe('The last run failed')
    expect(workflowState(row({ schedule, lastRun: failed, schedulePaused: true })).text).toBe('Schedule paused after a failed run')
    expect(workflowState(row({ lastRun: failed, runNow: { kind: 'running', text: '' } })).tone).toBe('busy')
    expect(workflowState(row({ lastRun: failed, runNow: { kind: 'waiting', text: '' } })).text).toBe('Waiting for you')
  })

  test('a workflow nobody approved asks for a review', () => {
    expect(workflowState(row({ versions: [version(1)], newestUnapprovedVersion: 1 })).text).toBe('Review it before the first run')
  })
})

describe('versionToReview', () => {
  test('a newer version waits; an older one that was never approved does not', () => {
    expect(versionToReview(row({ versions: [version(1)], newestUnapprovedVersion: 1 }))).toBe(1)
    expect(versionToReview(row({ versions: [version(2), inUse], newestUnapprovedVersion: 2 }))).toBe(2)
    expect(versionToReview(row({ versions: [version(3, { approved: true, active: true }), version(2)], newestUnapprovedVersion: 2 }))).toBeNull()
  })
})

const snapshot = (overrides: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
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
})

describe('tab marks', () => {
  const waiting = (runId: string, status: string): never => ({ runId, workflowId: 'wf', status, stepIndex: 0, log: [] }) as never

  test('one sign-in request counts once, however many runs wait for it', () => {
    const status = snapshot({
      signInRequests: [{ site: 'a.example', openedAt: '2026-01-01T00:00:00Z', waitingRunCount: 2, source: 'run' }],
      waitingRuns: [waiting('r1', 'sign-in-requested'), waiting('r2', 'sign-in-requested'), waiting('r3', 'ask-human')],
    })
    expect(needsYouCount(status)).toBe(2)
    expect(needsYouCount(null)).toBe(0)
  })

  test('a failed sync or an unseen account deletion marks the way to Account', () => {
    const fine: DeliveryStatus = {
      paired: true,
      lastSyncAt: null,
      lastSyncError: null,
      pendingCount: 0,
      schedulesSyncError: null,
      backupSyncError: null,
      accountDeleted: false,
      accountDeletedNoticeSeen: false,
    }
    expect(accountNeedsLook(fine)).toBe(false)
    expect(accountNeedsLook({ ...fine, schedulesSyncError: 'no' })).toBe(true)
    expect(accountNeedsLook({ ...fine, paired: false, accountDeleted: true })).toBe(true)
    expect(accountNeedsLook({ ...fine, paired: false, accountDeleted: true, accountDeletedNoticeSeen: true })).toBe(false)
  })

  test('a page below a tab keeps that tab lit', () => {
    expect(tabOf({ kind: 'workflow', workflowId: 'wf' })).toBe('home')
    expect(tabOf({ kind: 'files' })).toBe('settings')
  })
})

test('the latest results come newest first', () => {
  const workflow = (id: string): never => ({ id, name: id, activeVersion: null, versions: [] }) as never
  const run = (recordedAt: string): never => ({ runId: recordedAt, recordedAt, state: { status: 'succeeded', log: [] } }) as never
  const results = toRecentResults(
    snapshot({
      workflows: [workflow('a'), workflow('b'), workflow('never')],
      lastRunPerWorkflow: { a: run('2026-01-01T00:00:00Z'), b: run('2026-01-02T00:00:00Z') },
    }),
    new Date('2026-01-03T00:00:00Z'),
  )
  expect(results.map((result) => result.workflowId)).toEqual(['b', 'a'])
})
