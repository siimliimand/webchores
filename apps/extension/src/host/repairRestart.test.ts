/**
 * add-repair-flow (tasks 3.2/3.4) — the runner's restart + chronic halves,
 * through the REAL host + REAL machine + REAL stores over MemoryDriver:
 *
 * - `finalizeWaiting` writes the repair-runs RESTART context (occurrence,
 *   inputs, trigger, version) next to the snapshot; expiry and user-stop
 *   remove both;
 * - `restartRepair` starts the SAME occurrence from step one with the NEW
 *   active version and the SAME inputs (a fresh runId through the ordinary
 *   queue seam), removes the waiting run + context + snapshot + tab, and
 *   resumes a page-changed pause but NEVER a `repair-exhausted` one;
 * - the chronic counter (a): a page-changed failure on a repair-provenance
 *   version at the SAME step counts; the SECOND one pauses the schedule
 *   `repair-exhausted` with the notice + change-log entries;
 * - a CLEAN run resets the counter (the reporting hook).
 */

import { describe, expect, test } from 'vitest'
import type { FakePageScript } from '@bwa/interpreter'
import { validateWorkflow, workflowDocumentSchema, type WorkflowDocument } from '@bwa/workflow-schema'
import {
  incrementRepairFailures,
  loadActiveRun,
  loadDeviceNotices,
  loadRepairFailures,
  isRunResultOutboxEntry,
  loadResultOutbox,
  loadRunHistory,
  loadSchedules,
  loadWaitingRuns,
  saveSchedule,
  setActiveVersion,
  setSchedulePaused,
  importWorkflow,
} from '../lib/stores'
import { makeQueueEntry } from './queue'
import { loadRepairRunContext, saveRepairFixed } from '../repair/runs'
import { loadRepairSnapshot } from '../repair/snapshots'
import { makeDoc, makeHarness, portalDomain, type HostHarness } from './fakes'

const PORTAL = portalDomain()
const STATEMENTS = `https://${PORTAL}/statements`

/** The drifted statements page: the heading is there, the Export control is GONE. */
function driftedPage(): FakePageScript {
  return {
    urlPrefix: STATEMENTS,
    elements: [{ text: 'Statements for February 2026' }],
  }
}

/** The healed page: the Export control answers the repaired `text=Export` locator. */
function healedPage(): FakePageScript {
  return {
    urlPrefix: STATEMENTS,
    elements: [
      { text: 'Statements for February 2026' },
      { text: 'Export', locators: ['text=Export'] },
    ],
  }
}

function makeClickDoc(id: string, version = 1): WorkflowDocument {
  return makeDoc({
    id,
    schema: '1.0',
    version,
    name: `Fetch ${id}`,
    kind: 'fetch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: STATEMENTS, expect: { textVisible: 'Statements' }, onFail: 'stop' },
      {
        id: 's2',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=.export-old'] },
        expect: { textVisible: 'Statements for February 2026' },
      },
    ],
  })
}

/** The repaired doc: version + 1, ONLY s2's locators changed. */
function repairedDoc(old: WorkflowDocument): WorkflowDocument {
  const raw = {
    ...old,
    version: old.version + 1,
    changeNote: 'Repair: step "s2" locator updated after the page changed (not-found).',
    steps: old.steps.map((step) => (step.id === 's2' ? { ...step, target: { locators: ['text=Export'] } } : step)),
  }
  const validation = validateWorkflow(raw)
  if (!validation.ok) throw new Error('fixture repair doc must validate')
  return workflowDocumentSchema.parse(raw)
}

/** A scheduled queue entry whose occurrence identity the restart must carry. */
function scheduledEntry(doc: WorkflowDocument, runId: string) {
  return makeQueueEntry({
    runId,
    workflowId: doc.id,
    version: doc.version,
    occurrence: { id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' },
    trigger: 'scheduled',
    resolvedInputs: { month: '2026-02' },
    now: new Date('2026-11-25T08:00:00.000Z'),
  })
}

/** Enqueues a scheduled entry, lets it start, and advances into the s2 page-changed wait. */
async function startAndFail(h: HostHarness, doc: WorkflowDocument, runId: string): Promise<void> {
  const { enqueueRun } = await import('../lib/stores')
  await enqueueRun(scheduledEntry(doc, runId))
  await h.host.maybeStartNext('enqueued')
  await h.host.advanceActive({ type: 'step-completed' })
  expect((await loadWaitingRuns()).find((run) => run.runId === runId)?.waiting?.reason).toBe('page-changed')
}

describe('the restart context (task 3.2)', () => {
  test('finalizeWaiting writes the context; the expiry removes it with the snapshot', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_ctx')
    await h.activate(doc)
    await startAndFail(h, doc, 'run-ctx')

    expect(await loadRepairRunContext('run-ctx')).toEqual({
      runId: 'run-ctx',
      workflowId: doc.id,
      stepId: 's2',
      kind: 'not-found',
      occurrence: { id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' },
      resolvedInputs: { month: '2026-02' },
      trigger: 'scheduled',
      versionAtFailure: 1,
    })
    // The snapshot path (task 1.3) wrote its entry too.
    expect(await loadRepairSnapshot('run-ctx')).not.toBeNull()

    // The late-window expiry ends the wait — context + snapshot die with it.
    await h.host.handleSignInExpiry('run-ctx')
    expect(await loadRepairRunContext('run-ctx')).toBeUndefined()
    expect(await loadRepairSnapshot('run-ctx')).toBeNull()
    expect((await loadWaitingRuns()).some((run) => run.runId === 'run-ctx')).toBe(false)
  })

  test('a user stop removes the context too', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_ctx_stop')
    await h.activate(doc)
    await startAndFail(h, doc, 'run-stop')
    expect(await h.host.stopRun('run-stop')).toBe(true)
    expect(await loadRepairRunContext('run-stop')).toBeUndefined()
    expect(await loadRepairSnapshot('run-stop')).toBeNull()
  })
})

describe('restartRepair (task 3.2 — restart, not resume)', () => {
  test('the SAME occurrence restarts from step one at the new active version; the page-changed pause resumes', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_restart')
    await h.activate(doc)
    // The schedule exists and is paused the ordinary (page-changed) way.
    await saveSchedule(doc.id, { version: 1, enabledAt: '2026-11-01T00:00:00.000Z' })
    await setSchedulePaused(doc.id, true)
    await startAndFail(h, doc, 'run-restart')

    // The accepted repair: version 2 active, its provenance `repair`.
    const v2 = repairedDoc(doc)
    await importWorkflow(v2, { source: 'repair', autoApplied: true })
    await setActiveVersion(doc.id, 2)
    await saveRepairFixed(doc.id, { stepId: 's2', version: 2, at: '2026-11-25T09:00:00.000Z' })
    // The page healed: the new target exists now.
    h.pages[0] = healedPage()

    const outcome = await h.host.restartRepair('run-restart')
    expect(outcome).toMatchObject({ ok: true })

    // The wait is over; context + snapshot consumed; the old tab is closed.
    expect((await loadWaitingRuns()).some((run) => run.runId === 'run-restart')).toBe(false)
    expect(await loadRepairRunContext('run-restart')).toBeUndefined()
    expect(await loadRepairSnapshot('run-restart')).toBeNull()
    expect(await h.host.automation.tabAlive('run-restart')).toBe(false)

    // The restarted run occupies the slot with the SAME occurrence + inputs
    // (a FRESH runId) — the queue seam the scheduler uses.
    const active = await loadActiveRun()
    expect(active).not.toBeNull()
    expect(active?.workflowId).toBe(doc.id)
    expect(active?.occurrence).toEqual({ id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' })
    expect(active?.resolvedInputs).toEqual({ month: '2026-02' })
    expect(active?.trigger).toBe('scheduled')
    expect(active?.runId).not.toBe('run-restart')
    expect(active?.status).toBe('running')

    // The ORIGINAL run ended in an explicit terminal state, in history and
    // the outbox (the backend's last-write-wins replaces its waiting row);
    // quiet (no notice), no failure detail, a closing log entry, no
    // demotion beyond the waiting one.
    const original = (await loadRunHistory()).filter((record) => record.runId === 'run-restart').at(-1)
    expect(original?.state.status).toBe('skipped-superseded')
    expect(original?.state.log.at(-1)?.warnings).toEqual(['superseded by the restart with the repaired version'])
    const reported = (await loadResultOutbox()).filter(isRunResultOutboxEntry).filter((entry) => entry.runId === 'run-restart')
    expect(reported.at(-1)).toMatchObject({ summary: { status: 'skipped-superseded' }, noticeWanted: false })
    expect(reported.at(-1)).not.toHaveProperty('supersededBy')

    // The page-changed pause resumed; enabledAt re-set, the reason cleared.
    const schedule = (await loadSchedules())[doc.id]
    expect(schedule?.paused).toBeUndefined()
    expect(schedule?.pausedReason).toBeUndefined()
    expect(schedule?.enabledAt).toBeDefined()
  })

  test('a repair-exhausted pause NEVER auto-resumes (the restart still runs)', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_exhausted')
    await h.activate(doc)
    await saveSchedule(doc.id, { version: 1, enabledAt: '2026-11-01T00:00:00.000Z' })
    await setSchedulePaused(doc.id, true, { pausedReason: 'repair-exhausted' })
    await startAndFail(h, doc, 'run-exhausted')

    const v2 = repairedDoc(doc)
    await importWorkflow(v2, { source: 'repair' })
    await setActiveVersion(doc.id, 2)
    h.pages[0] = healedPage()

    expect((await h.host.restartRepair('run-exhausted')).ok).toBe(true)
    // The chronic pause STAYS — the user must record the job again.
    const schedule = (await loadSchedules())[doc.id]
    expect(schedule?.paused).toBe(true)
    expect(schedule?.pausedReason).toBe('repair-exhausted')
    // ...but the accepted repair's occurrence still restarted.
    expect((await loadActiveRun())?.workflowId).toBe(doc.id)
    expect((await loadActiveRun())?.occurrence?.id).toBe(`${doc.id}@2026-11-25T08:00:00.000Z`)
  })

  test('a held device refuses; a stale runId is a no-op; nothing is disturbed', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_refuse')
    await h.activate(doc)
    await startAndFail(h, doc, 'run-refuse')

    await h.host.engageKillSwitch()
    expect(await h.host.restartRepair('run-refuse')).toMatchObject({ ok: false })
    expect((await loadWaitingRuns()).some((run) => run.runId === 'run-refuse')).toBe(true)
    expect(await loadRepairRunContext('run-refuse')).toBeDefined()
    await h.host.releaseKillSwitch()

    // A stale runId: nothing to restart.
    expect(await h.host.restartRepair('run-never-was')).toMatchObject({ ok: false })
  })
})

describe('the chronic counter (task 3.4a)', () => {
  test('two same-step failures on a repaired version pause the schedule; both increments are logged', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_chronic')
    const v2 = repairedDoc(doc)
    await importWorkflow(v2, { source: 'repair', autoApplied: true })
    await setActiveVersion(doc.id, 2)
    await saveSchedule(doc.id, { version: 2, enabledAt: '2026-11-01T00:00:00.000Z' })
    await saveRepairFixed(doc.id, { stepId: 's2', version: 2, at: '2026-11-25T09:00:00.000Z' })

    // First failure: counted, logged, not paused.
    await startAndFail(h, v2, 'run-chronic-1')
    expect(await loadRepairFailures(doc.id)).toBe(1)
    const record = await import('../lib/stores').then((stores) => stores.loadWorkflowRecord(doc.id))
    expect(record?.changeLog.filter((entry) => entry.kind === 'repair')).toHaveLength(1)
    // Stop the first wait so the next run can start (stop consumes the context).
    await h.host.stopRun('run-chronic-1')

    // Second failure: the schedule pauses repair-exhausted + the notice.
    await startAndFail(h, v2, 'run-chronic-2')
    expect(await loadRepairFailures(doc.id)).toBe(2)
    const record2 = await import('../lib/stores').then((stores) => stores.loadWorkflowRecord(doc.id))
    const repairs = record2?.changeLog.filter((entry) => entry.kind === 'repair') ?? []
    expect(repairs).toHaveLength(3) // both increments + the pause entry naming it
    expect(repairs.at(-1)?.detail).toContain('paused')
    const schedule = (await loadSchedules())[doc.id]
    expect(schedule?.paused).toBe(true)
    expect(schedule?.pausedReason).toBe('repair-exhausted')
    const notices = await loadDeviceNotices()
    expect(notices.some((notice) => notice.kind === 'repair-exhausted' && notice.text.includes('Record the job again'))).toBe(true)
  })

  test('a failure at a DIFFERENT step than the repaired one does not count', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_chronic_other')
    const v2 = repairedDoc(doc)
    await importWorkflow(v2, { source: 'repair' })
    await setActiveVersion(doc.id, 2)
    await saveRepairFixed(doc.id, { stepId: 's1', version: 2, at: '2026-11-25T09:00:00.000Z' }) // a DIFFERENT step was repaired

    await startAndFail(h, v2, 'run-chronic-other')
    expect(await loadRepairFailures(doc.id)).toBe(0)
  })

  test('a CLEAN run resets the counter (the reporting hook)', async () => {
    const h = await makeHarness({ pages: [healedPage()] })
    const doc = repairedDoc(makeClickDoc('wf_reset')) // the repaired doc: s2 targets `text=Export`
    await importWorkflow(doc, { source: 'repair' })
    await setActiveVersion(doc.id, doc.version)
    await saveRepairFixed(doc.id, { stepId: 's2', version: doc.version, at: '2026-11-25T09:00:00.000Z' })
    await incrementRepairFailures(doc.id)
    await incrementRepairFailures(doc.id)
    expect(await loadRepairFailures(doc.id)).toBe(2)

    // The run succeeds on the healed page; the clean outcome resets.
    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    await h.host.advanceActive({ type: 'step-completed' })
    await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadRunHistory()).at(-1)?.state.status).toBe('succeeded')
    expect(await loadRepairFailures(doc.id)).toBe(0)
  })
})
