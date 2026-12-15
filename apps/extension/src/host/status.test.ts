/**
 * Status snapshot tests: the `get-status` payload the side panel renders,
 * derived purely from the stores (task 4.1 protocol).
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState } from '@bwa/interpreter'
import {
  appendRunRecord,
  enqueueRun,
  engageKillSwitch,
  importWorkflow,
  recordApproval,
  recordScheduleChange,
  removeSchedule,
  saveSchedule,
  setActiveRun,
  setActiveVersion,
  setWorkflowTrigger,
} from '../lib/stores'
import { makeFetchDoc, makeHarness, portalDomain, portalOrigin, type HostHarness } from './fakes'

let h: HostHarness

beforeEach(async () => {
  h = await makeHarness()
})

describe('buildStatusSnapshot', () => {
  test('aggregates workflows, runs, queue, hold flag, last-run map and badge', async () => {
    const doc = { ...makeFetchDoc('wf_snap'), trigger: { type: 'schedule' as const, cron: '0 9 * * *', timezone: 'UTC' } }
    await importWorkflow(doc)
    await recordApproval('wf_snap', 1, { requestedOrigins: [portalOrigin()], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_snap', 1)
    await saveSchedule('wf_snap', { version: 1 })

    const active = createRunState({ runId: 'run-1', workflowId: 'wf_snap', trigger: 'on-demand', startedAtDueRef: 'ref' })
    const running = { ...active, status: 'running' as const, stepIndex: 1 }
    await setActiveRun(running)
    await appendRunRecord({ runId: 'run-0', workflowId: 'wf_snap', state: { ...running, runId: 'run-0' }, recordedAt: '2026-11-25T07:00:00.000Z' })
    await appendRunRecord({ runId: 'run-1', workflowId: 'wf_snap', state: running, recordedAt: '2026-11-25T08:00:00.000Z' })

    const snapshot = await h.host.buildStatusSnapshot()

    expect(snapshot.activeRun?.runId).toBe('run-1')
    expect(snapshot.waitingRuns).toEqual([])
    expect(snapshot.held).toBe(false)
    expect(snapshot.badge.text).toBe('▶') // running

    expect(snapshot.workflows).toHaveLength(1)
    const entry = snapshot.workflows[0]
    expect(entry?.id).toBe('wf_snap')
    expect(entry?.activeVersion).toBe(1)
    const version = entry?.versions[0]
    expect(version?.version).toBe(1)
    expect(version?.approved).toBe(true)
    expect(version?.requestedOrigins).toEqual([`*://*.${portalDomain()}/*`])
    expect(version?.scheduled).toBe(true) // read from the schedules store — the alarms' source of truth
    expect(version?.active).toBe(true)

    expect(snapshot.lastRunPerWorkflow['wf_snap']?.runId).toBe('run-1') // most recent wins
  })

  test('the scheduled flag reads the schedule store, not the change log; the hold flag turns the badge red', async () => {
    const doc = { ...makeFetchDoc('wf_flags'), trigger: { type: 'schedule' as const, cron: '0 9 * * *', timezone: 'UTC' } }
    await importWorkflow(doc)
    await setActiveVersion('wf_flags', 1)
    await engageKillSwitch()

    // Change-log entries alone do NOT flip the flag any more — the store does.
    await recordScheduleChange('wf_flags', 1, true)
    let snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.workflows[0]?.versions[0]?.scheduled).toBe(false)
    expect(snapshot.workflows[0]?.versions[0]?.approved).toBe(false)

    // Scheduled → the flag is on; unscheduled → off again.
    await saveSchedule('wf_flags', { version: 1 })
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.workflows[0]?.versions[0]?.scheduled).toBe(true)
    // An entry without a trigger never fires, so it is not "scheduled".
    await setWorkflowTrigger('wf_flags', undefined)
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.workflows[0]?.versions[0]?.scheduled).toBe(false)
    expect(snapshot.workflows[0]?.trigger).toBeUndefined()
    await removeSchedule('wf_flags')
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.workflows[0]?.versions[0]?.scheduled).toBe(false)

    expect(snapshot.held).toBe(true)
    expect(snapshot.badge.text).toBe('!')
    expect(snapshot.badge.color).toBe('#d93025') // needs-attention
  })

  test('queued runs ride along in arrival order', async () => {
    const doc = makeFetchDoc('wf_queue')
    await importWorkflow(doc)
    await setActiveVersion('wf_queue', 1)
    await enqueueRun(h.entryFor(doc, 'run-q1'))
    await enqueueRun(h.entryFor(doc, 'run-q2'))

    const snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.queuedRuns.map((entry) => entry.runId)).toEqual(['run-q1', 'run-q2'])
  })

  test('the away summary rides the snapshot and marks the badge until seen (task 2.3, unpaired too)', async () => {
    const { recordAwaySummaryItems } = await import('../lib/stores')
    let snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.awaySummary).toBeNull()

    await recordAwaySummaryItems(
      [{ kind: 'expired', workflowId: 'wf_snap', workflowName: 'Fetch wf_snap', runId: 'run-away', dueTimeIso: '2026-11-25T08:00:00.000Z' }],
      '2026-11-25T09:00:00.000Z',
    )
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.awaySummary?.items).toHaveLength(1)
    // Unseen summary → the away DOT, below needs-attention and above the rest.
    expect(snapshot.badge.text).toBe('•')
    expect(snapshot.badge.color).toBe('#5f6368')

    const { markAwaySummarySeen } = await import('../lib/stores')
    await markAwaySummarySeen()
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.awaySummary?.seen).toBe(true)
    expect(snapshot.badge.text).toBeNull() // seen → the mark clears
  })

  test('the driver round-trips the snapshot payloads (JSON-safe, decision 4)', async () => {
    const doc = makeFetchDoc('wf_json')
    await importWorkflow(doc)
    const snapshot = await h.host.buildStatusSnapshot()
    const roundTripped = JSON.parse(JSON.stringify(snapshot)) as unknown
    expect(roundTripped).toEqual(snapshot) // everything we persist is JSON-safe
  })

  test('the live recording session rides the snapshot (tasks 2.1/2.10 of add-recorder)', async () => {
    const { saveRecorderSession, clearRecorderSession } = await import('../recorder/store')
    // Idle: null.
    let snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.recorderSession).toBeNull()

    await saveRecorderSession({
      workflowId: 'wf_rec_live',
      name: 'Fetch statement',
      origin: portalDomain(),
      startedAt: '2026-11-25T07:30:00.000Z',
      status: 'suspended-sign-in',
      tabId: 11,
      suspendedAt: '2026-11-25T07:31:00.000Z',
      steps: [
        {
          id: 's1',
          type: 'navigate',
          url: `https://${portalDomain()}/statements`,
          capture: {
            url: `https://${portalDomain()}/statements`,
            locators: [{ locator: 'css=body', matches: 1 }],
            dataSent: false,
          },
        },
      ],
      placeholders: [],
    })
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.recorderSession).toEqual({
      workflowId: 'wf_rec_live',
      name: 'Fetch statement',
      origin: portalDomain(),
      startedAt: '2026-11-25T07:30:00.000Z',
      status: 'suspended-sign-in',
      stepCount: 1,
    })

    await clearRecorderSession()
    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.recorderSession).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* Paused schedules + notices + prefs (tasks 3.3/5.2/6.1)               */
/* ------------------------------------------------------------------ */

import { addDeviceNotice, saveNoticePref, setSchedulePaused } from '../lib/stores'

describe('the snapshot\u2019s schedule state and notices (tasks 3.3/5.2/6.1)', () => {
  test('schedulePaused + successNotices ride the workflow entry; device notices ride the snapshot', async () => {
    const doc = makeFetchDoc('wf_panel')
    await importWorkflow(doc)
    await recordApproval('wf_panel', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_panel', 1)
    await saveSchedule('wf_panel', { version: 1, enabledAt: '2026-11-25T08:00:00.000Z' })

    // Nothing paused, no toggle: the fields stay absent (additive convention).
    let snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.workflows[0]?.schedulePaused).toBeUndefined()
    expect(snapshot.workflows[0]?.successNotices).toBeUndefined()
    expect(snapshot.deviceNotices).toEqual([])

    // Pause + toggle + a notice: all three surface.
    await setSchedulePaused('wf_panel', true)
    await saveNoticePref('wf_panel', { successNotices: true })
    await addDeviceNotice({ kind: 'schedule-paused', workflowId: 'wf_panel', workflowName: doc.name, text: 'paused' }, h.clock.now())

    snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.workflows[0]?.schedulePaused).toBe(true)
    expect(snapshot.workflows[0]?.successNotices).toBe(true)
    expect(snapshot.deviceNotices).toHaveLength(1)
    expect(snapshot.deviceNotices![0]).toMatchObject({ kind: 'schedule-paused', workflowId: 'wf_panel', workflowName: doc.name })
  })

  test('a withdrawn notice surfaces the same way (the heartbeat/schedules-sync duty)', async () => {
    const doc = makeFetchDoc('wf_withdrawn')
    await importWorkflow(doc)
    await addDeviceNotice(
      { kind: 'withdrawn', workflowId: 'wf_withdrawn', workflowName: doc.name, text: 'moved to another device' },
      h.clock.now(),
    )
    const snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.deviceNotices).toHaveLength(1)
    expect(snapshot.deviceNotices![0]).toMatchObject({ kind: 'withdrawn', workflowId: 'wf_withdrawn' })
  })
})
