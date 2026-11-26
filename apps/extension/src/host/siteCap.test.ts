/**
 * Per-site hourly run cap tests (task 5.4, baseline: "Runs per site are rate
 * limited" — "A trigger arriving above the cap MUST be held in the queue,
 * not dropped").
 *
 * The baseline fixes the RULE but leaves the NUMBER open; this build caps at
 * SITE_RUNS_PER_HOUR = 6 run starts per site per rolling hour (see
 * siteCap.ts). Scenarios:
 *
 * - three runs for one site inside the hour: the first starts, the excess
 *   are HELD (stay pending, visibly, in arrival order);
 * - a different site's queued run starts despite the first site being
 *   capped (per-site blocking, not head-of-line blocking);
 * - an hour later (clock advance) the held runs start oldest-first;
 * - on-demand runs (task 5.5) count toward the cap and are subject to it.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState, type RunState } from '@bwa/interpreter'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { appendRunRecord, loadActiveRun, loadRunHistory, loadRunQueue, type RunRecord } from '../lib/stores'
import { makeDoc, makeHarness, portalDomain, portalOrigin, type HostHarness } from './fakes'
import { isSiteAtCap, primarySiteOf, SITE_RUNS_PER_HOUR } from './siteCap'

const OTHER = 'other.example'
const OTHER_ORIGIN = `*://*.${OTHER}/*`

function makeTwoStepDoc(id: string, domain: string, text: string): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Cap ${id}`,
    kind: 'fetch',
    permissions: { domains: [domain], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: `https://${domain}/page`, expect: { textVisible: text }, onFail: 'stop' },
      { id: 's2', type: 'assert', expect: { textVisible: text } },
    ],
  })
}

let h: HostHarness
let portalDoc: WorkflowDocument
let otherDoc: WorkflowDocument

beforeEach(async () => {
  h = await makeHarness({
    grantedOrigins: [portalOrigin(), OTHER_ORIGIN],
    pages: [
      { urlPrefix: `https://${portalDomain()}/`, elements: [{ text: 'Statements' }] },
      { urlPrefix: `https://${OTHER}/`, elements: [{ text: 'Other' }] },
    ],
  })
  portalDoc = makeTwoStepDoc('wf_portal', portalDomain(), 'Statements')
  otherDoc = makeTwoStepDoc('wf_other', OTHER, 'Other')
  await h.activate(portalDoc)
  await h.activate(otherDoc)
})

/** Seed `count` succeeded portal runs recorded `minutesAgo` before the clock. */
async function seedPortalRuns(count: number, minutesAgo: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    const recordedAt = new Date(h.clock.now().getTime() - minutesAgo * 60_000)
    await appendRunRecord({
      runId: `run-seed-${index}`,
      workflowId: portalDoc.id,
      state: createRunState({ runId: `run-seed-${index}`, workflowId: portalDoc.id, trigger: 'scheduled', startedAtDueRef: 'ref' }),
      recordedAt: recordedAt.toISOString(),
    })
  }
}

describe('isSiteAtCap (pure counting)', () => {
  const historyEntry = (workflowId: string, recordedAt: string, status: RunState['status'] = 'succeeded'): RunRecord => {
    const base = createRunState({ runId: `run-${workflowId}-${recordedAt}`, workflowId, trigger: 'scheduled', startedAtDueRef: 'ref' })
    return { runId: base.runId, workflowId, state: { ...base, status }, recordedAt }
  }

  test('counts in-window runs of the same site; cap reached exactly at SITE_RUNS_PER_HOUR', () => {
    const now = new Date('2026-11-25T08:00:00Z')
    const history = Array.from({ length: SITE_RUNS_PER_HOUR - 1 }, (_, i) =>
      historyEntry('wf_portal', new Date(now.getTime() - (i + 1) * 60_000).toISOString()),
    )
    const params = { site: portalDomain(), history, siteByWorkflow: { wf_portal: portalDomain() }, now }
    expect(isSiteAtCap(params)).toBe(false)
    const atCap = { ...params, history: [...history, historyEntry('wf_portal', new Date(now.getTime() - 120_000).toISOString())] }
    expect(isSiteAtCap(atCap)).toBe(true)
  })

  test('runs older than the window and other sites do not count; expired-missed never counts', () => {
    const now = new Date('2026-11-25T08:00:00Z')
    const history = [
      // 61 minutes ago: outside the rolling hour
      historyEntry('wf_portal', new Date(now.getTime() - 61 * 60_000).toISOString()),
      // another site inside the window
      historyEntry('wf_other', new Date(now.getTime() - 5 * 60_000).toISOString()),
      // expired-missed records never started — excluded even inside the window
      historyEntry('wf_portal', new Date(now.getTime() - 3 * 60_000).toISOString(), 'expired-missed'),
      // exactly AT the cutoff counts (the window is [now - 1h, now])
      historyEntry('wf_portal', new Date(now.getTime() - 60 * 60_000).toISOString()),
    ]
    expect(isSiteAtCap({ site: portalDomain(), history, siteByWorkflow: { wf_portal: portalDomain(), wf_other: OTHER }, now, cap: 2 })).toBe(false)
    expect(isSiteAtCap({ site: portalDomain(), history, siteByWorkflow: { wf_portal: portalDomain(), wf_other: OTHER }, now, cap: 1 })).toBe(true)
  })

  test('primarySiteOf picks the first declared domain', () => {
    expect(primarySiteOf(portalDoc)).toBe(portalDomain())
    expect(primarySiteOf(otherDoc)).toBe(OTHER)
  })
})

describe('the cap holds excess runs in the queue (visible, in arrival order)', () => {
  test('first run starts; the excess is held; a DIFFERENT site still starts; an hour later the held run starts oldest-first', async () => {
    // Five portal runs in the last hour: the next portal run is the sixth
    // (allowed), everything after it for that site is capped.
    await seedPortalRuns(SITE_RUNS_PER_HOUR - 1, 10)

    // Arrival order: A (portal), B (portal), C (portal), D (other site).
    await h.host.enqueue({ ...h.entryFor(portalDoc, 'run-A'), version: portalDoc.version })
    await h.host.enqueue({ ...h.entryFor(portalDoc, 'run-B'), version: portalDoc.version })
    await h.host.enqueue({ ...h.entryFor(portalDoc, 'run-C'), version: portalDoc.version })
    await h.host.enqueue({ ...h.entryFor(otherDoc, 'run-D'), version: otherDoc.version })

    // A started (5 seeded + A = at cap now), it is ACTIVE.
    expect((await loadActiveRun())?.runId).toBe('run-A')

    // A finishes → the drain holds B and C (portal at cap) and starts D
    // (different site — per-site blocking, not head-of-line blocking).
    await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadActiveRun())?.runId).toBe('run-D')
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-B', 'run-C'])

    // D finishes → nothing startable: both remaining entries are portal runs.
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadActiveRun()).toBeNull()
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-B', 'run-C'])

    // An hour later the seeded runs left the rolling window → the held runs
    // start oldest-first, one at a time.
    h.clock.advance(61 * 60_000)
    await h.host.maybeStartNext('wait-resolved')
    expect((await loadActiveRun())?.runId).toBe('run-B')
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-C'])

    await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadActiveRun())?.runId).toBe('run-C')
    expect(await loadRunQueue()).toEqual([])
  })

  test('an entire capped site blocks nothing else: the queue drains up to the cap as slots free', async () => {
    await seedPortalRuns(SITE_RUNS_PER_HOUR, 5) // portal already at cap
    // A different site runs freely: it starts immediately.
    await h.host.enqueue(h.entryFor(otherDoc, 'run-O1'))
    expect((await loadActiveRun())?.runId).toBe('run-O1')
    // Portal entries enqueued meanwhile stay HELD (queue, not dropped).
    await h.host.enqueue(h.entryFor(portalDoc, 'run-P1'))
    await h.host.enqueue(h.entryFor(portalDoc, 'run-P2'))
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual(['run-P1', 'run-P2'])
  })
})

describe('on-demand runs are subject to the same cap (task 5.5)', () => {
  test('a capped on-demand run stays queued; the reply contract is stable', async () => {
    await seedPortalRuns(SITE_RUNS_PER_HOUR, 2) // portal at cap

    const result = await h.host.runOnDemand(portalDoc.id)
    expect(result.ok).toBe(true) // accepted: it is queued, not dropped
    const runId = result.ok ? result.runId : ''

    // Held visibly in the queue; nothing started; no NEW history written
    // (only the six seeded entries are there).
    expect((await loadRunQueue()).map((entry) => entry.runId)).toEqual([runId])
    expect(await loadActiveRun()).toBeNull()
    expect((await loadRunHistory()).filter((record) => record.runId === runId)).toEqual([])

    // An hour later the run leaves the queue under the same trigger.
    h.clock.advance(61 * 60_000)
    await h.host.maybeStartNext('wait-resolved')
    expect((await loadActiveRun())?.runId).toBe(runId)
    expect(await loadRunQueue()).toEqual([])
  })

  test('an uncapped on-demand run starts immediately as before', async () => {
    await seedPortalRuns(SITE_RUNS_PER_HOUR - 1, 2)
    const result = await h.host.runOnDemand(portalDoc.id)
    expect(result.ok).toBe(true)
    expect((await loadActiveRun())?.runId).toBe(result.ok ? result.runId : '')
    expect(await loadRunQueue()).toEqual([])
  })
})
