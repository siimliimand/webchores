/**
 * add-repair-flow (task 1.3) — the host routes a page-changed failure into
 * waiting, through the REAL host + REAL machine + REAL stores over
 * MemoryDriver:
 *
 * - a page-changed failure finalizes `ask-human` with reason `page-changed`,
 *   recorded like every waiting state (outbox entry: `finishedAt: null`, the
 *   log entry carrying `outcome: 'page-changed'`) — and the automation tab
 *   STAYS REGISTERED (the repair flow works on the live page);
 * - the sign-in flow is untouched: no settle adoption, no request raised;
 * - the late-window expiry is armed exactly like a sign-in wait (an
 *   occurrence-bearing wait only — on-demand arms nothing) and an expired
 *   repair wait ends `expired-missed`, closing the tab and removing the
 *   failure-time snapshot;
 * - the failure-time masked snapshot is stored at wait time (a recorded
 *   secret value never survives);
 * - list-missing (a broken Watch list) pauses the schedule on the WAIT path;
 * - resume and user-stop remove the snapshot.
 */

import { describe, expect, test } from 'vitest'
import type { FakeElement, FakePageScript } from '@bwa/interpreter'
import {
  enqueueRun,
  isRunResultOutboxEntry,
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadSchedules,
  loadSignInRequests,
  loadWaitingRuns,
  saveSchedule,
  type RunResultOutboxEntry,
} from '../lib/stores'
import { makeQueueEntry } from './queue'
import { loadRepairSnapshot, saveRepairSnapshot } from '../repair/snapshots'
import { makeDoc, makeHarness, portalDomain, type HostHarness } from './fakes'
import { signInExpireAlarmName } from './signIn'

const PORTAL = portalDomain()
const STATEMENTS = `https://${PORTAL}/statements`

/** The drifted statements page: the heading is there, the Export button is GONE. */
function driftedPage(extra: FakeElement[] = []): FakePageScript {
  return {
    urlPrefix: STATEMENTS,
    elements: [
      { text: 'Statements for February 2026' },
      { text: 'Prepared for v1@example.com. SECRET-TOKEN-1234' },
      ...extra,
    ],
  }
}

/** A two-step fetch whose click target no longer exists on the page. */
function makeClickDoc(id: string, opts: { trigger?: Record<string, unknown> } = {}) {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: `Fetch ${id}`,
    kind: 'fetch',
    ...(opts.trigger !== undefined ? { trigger: opts.trigger } : {}),
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      {
        id: 's1',
        type: 'navigate',
        url: STATEMENTS,
        expect: { textVisible: 'Statements' },
        onFail: 'stop',
      },
      {
        id: 's2',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Export"]'] },
        expect: { textVisible: 'Exported' },
      },
    ],
  })
}

/** A VALID watch document: navigate → scoped extract → compare. */
function makeWatchDoc(id: string) {
  return makeDoc({
    id,
    schema: '1.0',
    version: 1,
    name: 'Watch the notices',
    kind: 'watch',
    permissions: { domains: [PORTAL], writes: false },
    inputs: {},
    steps: [
      {
        id: 'go',
        type: 'navigate',
        url: `https://${PORTAL}/notices`,
        expect: { textVisible: 'Notices', timeoutMs: 5000 },
      },
      {
        id: 'rows',
        type: 'extract',
        set: 'rows_var',
        target: {
          locators: ['css=ul.notices li'],
          within: { role: 'list', containsText: 'Notices' },
        },
        expect: { elementPresent: 'css=ul.notices li', timeoutMs: 5000 },
      },
      { id: 'check_updates', type: 'compare', source: 'rows_var' },
    ],
  })
}

async function runResults(): Promise<RunResultOutboxEntry[]> {
  return (await loadResultOutbox()).filter((entry): entry is RunResultOutboxEntry => isRunResultOutboxEntry(entry))
}

describe('the page-changed wait finalization (task 1.3)', () => {
  test('the run waits ask-human/page-changed, keeps its registered tab, and reports like a waiting run', async () => {
    const h: HostHarness = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_repair_wait')
    await h.activate(doc)

    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    const runId = started.ok ? started.runId : ''
    // Register the run's tab the way the real adapter's openPage does.
    const tabId = await h.host.automation.openTab(STATEMENTS, runId)

    // Step s2 (the click) fails page-changed.
    await h.host.advanceActive({ type: 'step-completed' })

    const waiting = await loadWaitingRuns()
    expect(waiting).toHaveLength(1)
    const run = waiting[0]
    expect(run?.status).toBe('ask-human')
    expect(run?.waiting?.reason).toBe('page-changed')
    expect(run?.waiting?.stepId).toBe('s2')
    expect(run?.failure?.code).toBe('LOCATOR_MISS')
    expect(run?.failure?.pageChanged).toBe('not-found')

    // THE TAB STAYS: the window-manager registry still maps runId → tabId —
    // the repair flow works on the live page; only expiry/stop/resume end it.
    expect(await h.host.automation.tabAlive(runId)).toBe(true)
    expect(await h.host.automation.runIdsForTab(tabId)).toContain(runId)

    // The slot is free for other runs.
    expect(await loadActiveRun()).toBeNull()

    // No sign-in machinery moved: no settle adoption, no request, no email.
    expect(h.settledRunTabs).toEqual([])
    expect(await loadSignInRequests()).toEqual([])
    expect((await loadResultOutbox()).every((entry) => isRunResultOutboxEntry(entry))).toBe(true)

    // The waiting record carries the free-string outcome on the log entry.
    const result = (await runResults()).find((entry) => entry.runId === runId)
    expect(result?.summary.status).toBe('ask-human')
    expect(result?.finishedAt).toBeNull()
    const entry = result?.log.find((step) => step.stepId === 's2')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
  })

  test('the failure-time snapshot is stored masked: the recorded secret never survives', async () => {
    const h = await makeHarness({
      pages: [driftedPage()],
      mappingEntries: { v1: { value: 'SECRET-TOKEN-1234', type: 'text' } },
    })
    const doc = makeClickDoc('wf_repair_snap')
    await h.activate(doc)
    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    await h.host.advanceActive({ type: 'step-completed' })

    const runId = started.ok ? started.runId : ''
    const snapshot = await loadRepairSnapshot(runId)
    expect(snapshot).not.toBeNull()
    expect(snapshot?.workflowId).toBe(doc.id)
    expect(snapshot?.stepId).toBe('s2')
    expect(snapshot?.kind).toBe('not-found')
    expect(snapshot?.url).toBe(STATEMENTS)
    // The page's ordinary text is quoted (device-side data for the prompt)…
    expect(snapshot?.snapshot).toContain('Statements for February 2026')
    // …but the RECORDED secret is replaced by its placeholder.
    expect(snapshot?.snapshot).toContain('{{v1}}')
    expect(snapshot?.snapshot).not.toContain('SECRET-TOKEN-1234')
  })

  test('an on-demand repair wait arms NO expiry alarm (it ends only by user action)', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_repair_ondemand')
    await h.activate(doc)
    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadWaitingRuns())[0]?.waiting?.reason).toBe('page-changed')
    expect(h.alarms.created.has(signInExpireAlarmName(started.ok ? started.runId : ''))).toBe(false)
  })

  test('a scheduled repair wait arms the late-window expiry; the alarm expires it expired-missed, closing the tab and the snapshot', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    // Daily 08:00 UTC, late window 6 hours (decision-log 002: hours XOR days).
    const doc = makeClickDoc('wf_repair_sched', {
      trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', lateRunHours: 6 },
    })
    await h.activate(doc)
    const runId = 'run-repair-sched'
    await enqueueRun(
      makeQueueEntry({
        runId,
        workflowId: doc.id,
        version: doc.version,
        occurrence: {
          id: `${doc.id}@2026-11-25T08:00:00.000Z`,
          dueTimeIso: '2026-11-25T08:00:00.000Z',
        },
        trigger: 'scheduled',
        resolvedInputs: {},
        now: h.clock.now(),
      }),
    )
    await h.host.maybeStartNext('enqueued')
    await h.host.advanceActive({ type: 'step-completed' })

    const tabId = await h.host.automation.openTab(STATEMENTS, runId)
    // due (08:00Z) + 6h = 14:00Z — the same late-window arithmetic a
    // sign-in wait uses.
    expect(h.alarms.created.get(signInExpireAlarmName(runId))?.when).toBe(Date.parse('2026-11-25T14:00:00.000Z'))

    // A snapshot exists; the expiry must take it down with the run.
    await saveRepairSnapshot(runId, {
      workflowId: doc.id,
      stepId: 's2',
      kind: 'not-found',
      url: STATEMENTS,
      snapshot: 'stale snapshot',
      capturedAt: h.clock.now().toISOString(),
    })

    await h.host.handleSignInExpiry(runId)

    const expired = (await loadRunHistory()).filter((record) => record.runId === runId).at(-1)?.state
    expect(expired?.status).toBe('expired-missed')
    expect(await loadWaitingRuns()).toHaveLength(0)
    expect(await loadRepairSnapshot(runId)).toBeNull()
    // The tab closed with the run: the registry forgot it and the tab is gone.
    expect(await h.host.automation.runIdsForTab(tabId)).not.toContain(runId)
  })

  test('resuming the run removes its snapshot; a fixed page finishes the run clean', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_repair_resume')
    await h.activate(doc)
    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    const runId = started.ok ? started.runId : ''
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadRepairSnapshot(runId)).not.toBeNull()

    // The user repaired the page (the button exists again), then resumed.
    const page = h.pages[0]
    if (page !== undefined)
      (page.elements ??= []).push({
        role: 'button',
        name: 'Export',
        locators: ['role=button[name="Export"]'],
        onEvent: { reveal: 'Exported' },
      })
    expect(await h.host.resumeWaiting(runId)).toBe(true)
    // The resume consumed the failed pass's snapshot; a SUCCESS captures none.
    expect(await loadRepairSnapshot(runId)).toBeNull()
    const final = (await loadRunHistory()).filter((record) => record.runId === runId).at(-1)?.state
    expect(final?.status).toBe('succeeded')
  })

  test('a user stop removes the snapshot and closes the run tab', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    const doc = makeClickDoc('wf_repair_stop')
    await h.activate(doc)
    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    const runId = started.ok ? started.runId : ''
    const tabId = await h.host.automation.openTab(STATEMENTS, runId)
    await h.host.advanceActive({ type: 'step-completed' })
    expect(await loadRepairSnapshot(runId)).not.toBeNull()

    expect(await h.host.stopRun(runId)).toBe(true)
    const stopped = (await loadRunHistory()).filter((record) => record.runId === runId).at(-1)?.state
    expect(stopped?.status).toBe('stopped-by-user')
    expect(await loadRepairSnapshot(runId)).toBeNull()
    expect(await h.host.automation.runIdsForTab(tabId)).not.toContain(runId)
  })

  test('the capture is best-effort: a broken adapter never breaks entering the wait', async () => {
    const h = await makeHarness({ pages: [driftedPage()] })
    // The adapter's capture explodes (a dead serialization, a throwing probe).
    const original = h.adapter.currentSession.bind(h.adapter)
    h.adapter.currentSession = async () => {
      const session = await original()
      if (session === null) return null
      return Object.assign(Object.create(Object.getPrototypeOf(session)) as typeof session, session, {
        capturePageText: async () => {
          throw new Error('the page serialization exploded')
        },
      })
    }
    const doc = makeClickDoc('wf_repair_boom')
    await h.activate(doc)
    const started = await h.host.runOnDemand(doc.id)
    expect(started.ok).toBe(true)
    // The wait STILL happened, and no snapshot exists.
    await h.host.advanceActive({ type: 'step-completed' })
    expect((await loadWaitingRuns())[0]?.waiting?.reason).toBe('page-changed')
    expect(await loadRepairSnapshot(started.ok ? started.runId : '')).toBeNull()
  })
})

describe('list-missing pauses the schedule on the WAIT path (task 1.3)', () => {
  test('a broken Watch list finalizes ask-human page-changed and pauses the workflow schedule', async () => {
    // The board TEXT is visible, the role=list CONTAINER is gone.
    const h = await makeHarness({
      pages: [
        {
          urlPrefix: `https://${PORTAL}/notices`,
          elements: [{ text: 'Notices board' }],
        },
      ],
    })
    const watchDoc = makeWatchDoc('wf_watch_repair')
    await h.activate(watchDoc)
    await saveSchedule('wf_watch_repair', { version: 1, enabledAt: h.clock.now().toISOString() })

    const started = await h.host.runOnDemand('wf_watch_repair')
    expect(started.ok).toBe(true)
    // One step-completed: the extract loses its container → the wait.
    await h.host.advanceActive({ type: 'step-completed' })

    const run = (await loadWaitingRuns())[0]
    expect(run?.status).toBe('ask-human')
    expect(run?.waiting?.reason).toBe('page-changed')
    expect(run?.failure?.pageChanged).toBe('list-missing')
    expect(run?.pauseSchedule).toBe(true)
    // The host paused the schedule through the standard path (notice included).
    expect((await loadSchedules())['wf_watch_repair']?.paused).toBe(true)
  })
})
