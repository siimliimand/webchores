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
  setActiveRun,
  setActiveVersion,
} from '../lib/stores'
import { makeFetchDoc, makeHarness, portalDomain, portalOrigin, type HostHarness } from './fakes'

let h: HostHarness

beforeEach(async () => {
  h = await makeHarness()
})

describe('buildStatusSnapshot', () => {
  test('aggregates workflows, runs, queue, hold flag, last-run map and badge', async () => {
    const doc = makeFetchDoc('wf_snap')
    await importWorkflow(doc)
    await recordApproval('wf_snap', 1, { requestedOrigins: [portalOrigin()], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_snap', 1)
    await recordScheduleChange('wf_snap', 1, true)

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
    expect(version?.scheduled).toBe(true) // derived from the change log
    expect(version?.active).toBe(true)

    expect(snapshot.lastRunPerWorkflow['wf_snap']?.runId).toBe('run-1') // most recent wins
  })

  test('a declined schedule change flips the derived scheduled flag; the hold flag turns the badge red', async () => {
    const doc = makeFetchDoc('wf_flags')
    await importWorkflow(doc)
    await setActiveVersion('wf_flags', 1)
    await recordScheduleChange('wf_flags', 1, true)
    await recordScheduleChange('wf_flags', 1, false)
    await engageKillSwitch()

    const snapshot = await h.host.buildStatusSnapshot()
    expect(snapshot.held).toBe(true)
    expect(snapshot.badge.text).toBe('!')
    expect(snapshot.badge.color).toBe('#d93025') // needs-attention
    expect(snapshot.workflows[0]?.versions[0]?.scheduled).toBe(false)
    expect(snapshot.workflows[0]?.versions[0]?.approved).toBe(false)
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

  test('the driver round-trips the snapshot payloads (JSON-safe, decision 4)', async () => {
    const doc = makeFetchDoc('wf_json')
    await importWorkflow(doc)
    const snapshot = await h.host.buildStatusSnapshot()
    const roundTripped = JSON.parse(JSON.stringify(snapshot)) as unknown
    expect(roundTripped).toEqual(snapshot) // everything we persist is JSON-safe
  })
})
