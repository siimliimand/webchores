/**
 * Task 8.1 + 8.2 tests: the per-step run log is recorded COMPLETELY (the
 * history record carries the full log; nothing drops it) and it carries NO
 * page content; every recorded state — terminal AND waiting — becomes an
 * outbox entry carrying the ingest contract's fields (scheduled due time,
 * notice flag, workflow name, log). Unit over MemoryDriver plus two
 * host-level runs through the real machine + fake adapter.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import { createRunState, type RunState, type StepLogEntry } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import {
  importWorkflow,
  isRunResultOutboxEntry,
  loadNoticePrefs,
  loadResultOutbox,
  loadRunHistory,
  loadStoredAttachments,
  loadWaitingRuns,
  recordStoredAttachment,
} from '../lib/stores'
import { FakeClock } from '@bwa/interpreter'
import { buildRunResultEntry, recordRunOutcome, runStartedAt } from './reporting'
import { makeFetchDoc, makeHarness, makeSignInDoc, portalDomain, type HostHarness } from './fakes'
import { makeQueueEntry } from './queue'

/* ------------------------------------------------------------------ */
/* Fixtures + the 8.1 no-page-content assertion                         */
/* ------------------------------------------------------------------ */

/** The ONLY keys a step log entry may carry — anything else is a leak. */
const STEP_LOG_KEYS = ['stepId', 'type', 'status', 'locatorMatched', 'checkResults', 'warnings', 'startedAt', 'endedAt'] as const

/** The ONLY keys a check result may carry (expected comes from the DOC, never the page). */
const CHECK_KEYS = ['check', 'passed', 'expected'] as const

/**
 * Task 8.1's no-leak invariant: log entries name steps, statuses, timings,
 * matched locators and check outcomes — no HTML, no extracted text, no page
 * content field of any kind (asserted structurally, not by guessing names).
 */
function assertLogCarriesNoPageContent(log: StepLogEntry[]): void {
  for (const entry of log) {
    for (const key of Object.keys(entry)) {
      expect(STEP_LOG_KEYS, `step log entry leaked a "${key}" field`).toContain(key)
    }
    for (const check of entry.checkResults ?? []) {
      for (const key of Object.keys(check)) {
        expect(CHECK_KEYS, `check result leaked a "${key}" field`).toContain(key)
      }
    }
  }
}

function stepLog(): StepLogEntry[] {
  return [
    {
      stepId: 's1',
      type: 'navigate',
      status: 'passed',
      locatorMatched: 'css=#login-button',
      checkResults: [{ check: 'textVisible', passed: true, expected: 'Statements' }],
      startedAt: '2026-11-25T08:00:01.000Z',
      endedAt: '2026-11-25T08:00:02.000Z',
    },
    {
      stepId: 's2',
      type: 'click',
      status: 'warned',
      warnings: ['fallback locator "css=a.next" matched at position 2 of 2'],
      startedAt: '2026-11-25T08:00:03.000Z',
      endedAt: '2026-11-25T08:00:04.000Z',
    },
  ]
}

function makeState(status: RunState['status'], opts: { occurrence: { id: string; dueTimeIso: string } | null; log?: StepLogEntry[]; waiting?: RunState['waiting'] }): RunState {
  const base = createRunState({
    runId: 'run-rep',
    workflowId: 'wf_rep',
    trigger: opts.occurrence === null ? 'on-demand' : 'scheduled',
    startedAtDueRef: opts.occurrence === null ? 'wf_rep@on-demand:2026-11-25T08:00:00.000Z' : `wf_rep@${opts.occurrence.dueTimeIso}`,
    ...(opts.occurrence !== null ? { occurrence: opts.occurrence } : {}),
  })
  return {
    ...base,
    status,
    ...(opts.waiting !== undefined ? { waiting: opts.waiting } : {}),
    log: opts.log ?? [],
  }
}

/* ------------------------------------------------------------------ */
/* 8.2: the entry builder                                               */
/* ------------------------------------------------------------------ */

describe('buildRunResultEntry (task 8.2)', () => {
  const recordedAt = '2026-11-25T08:05:00.000Z'
  const occurrence = { id: 'wf_rep@2026-11-25T08:00:00.000Z', dueTimeIso: '2026-11-25T08:00:00.000Z' }

  test('a TERMINAL state carries the notice flag, the finished instant, the due time and the full log', () => {
    const entry = buildRunResultEntry(makeState('succeeded', { occurrence, log: stepLog() }), { workflowName: 'Monthly statement', recordedAt })
    expect(entry.id).toBe(`run-rep:succeeded:${recordedAt}`)
    expect(entry.summary.status).toBe('succeeded')
    expect(entry.summary.endedAt).toBe(recordedAt)
    expect(entry.finishedAt).toBe(recordedAt)
    expect(entry.startedAt).toBe('2026-11-25T08:00:01.000Z') // the first step's start
    expect(entry.scheduledDueTime).toBe(occurrence.dueTimeIso)
    expect(entry.triggerKind).toBe('scheduled')
    expect(entry.noticeWanted).toBe(true)
    expect(entry.workflowName).toBe('Monthly statement')
    expect(entry.log).toEqual(stepLog())
  })

  test('a WAITING state is reported, not noticed: finishedAt null, noticeWanted false, due time set', () => {
    const entry = buildRunResultEntry(makeState('sign-in-requested', { occurrence, log: stepLog(), waiting: { reason: 'sign-in', stepId: 's1', sinceIso: recordedAt } }), {
      workflowName: 'Monthly statement',
      recordedAt,
    })
    expect(entry.summary.status).toBe('sign-in-requested')
    expect(entry.summary.endedAt).toBeUndefined() // not an ending
    expect(entry.finishedAt).toBeNull()
    expect(entry.noticeWanted).toBe(false) // the sign-in EMAIL entry is separate and exists
    expect(entry.scheduledDueTime).toBe(occurrence.dueTimeIso)
    expect(entry.log).toEqual(stepLog())
  })

  test('a REPLAY run is recorded but never noticed: noticeWanted false even when terminal (task 4.1 of add-recorder)', () => {
    // The additive `replay` marker rides the run state (host/replay.ts).
    const replayState = { ...makeState('succeeded', { occurrence: null, log: stepLog() }), replay: true as const }
    const entry = buildRunResultEntry(replayState, { workflowName: 'Fetch statements', recordedAt })
    expect(entry.summary.status).toBe('succeeded')
    expect(entry.finishedAt).toBe(recordedAt) // still recorded as finished
    expect(entry.noticeWanted).toBe(false) // a diagnostic replay does not email like a fetched result

    // The same state WITHOUT the flag notices normally (behaviour unchanged).
    const ordinary = buildRunResultEntry(makeState('succeeded', { occurrence: null, log: stepLog() }), { workflowName: 'W', recordedAt })
    expect(ordinary.noticeWanted).toBe(true)
  })

  test('an on-demand run has no scheduled due time and maps triggerKind accordingly', () => {
    const entry = buildRunResultEntry(makeState('succeeded', { occurrence: null, log: stepLog() }), { workflowName: 'Ad hoc', recordedAt })
    expect(entry.scheduledDueTime).toBeNull()
    expect(entry.triggerKind).toBe('on-demand')
  })

  test('a step-less run (pre-start refusal, expired occurrence) starts at the recording moment', () => {
    const state = makeState('skipped-duplicate', { occurrence })
    expect(runStartedAt(state, recordedAt)).toBe(recordedAt)
    const failed = { ...makeState('failed-and-notified', { occurrence: null }), failure: { code: 'check-failed', message: 'x' } }
    const entry = buildRunResultEntry(failed, { workflowName: 'W', recordedAt })
    expect(entry.startedAt).toBe(recordedAt)
    expect(entry.summary.failure).toEqual(failed.failure)
  })

  test('a skipped-superseded state carries supersededBy; other statuses omit the field (task 2.1)', () => {
    const supersedingRef = { id: 'wf_rep@2026-12-25T08:00:00.000Z', dueTimeIso: '2026-12-25T08:00:00.000Z' }
    const entry = buildRunResultEntry({ ...makeState('skipped-superseded', { occurrence }), supersededBy: supersedingRef }, { workflowName: 'W', recordedAt })
    expect(entry.summary.status).toBe('skipped-superseded')
    expect(entry.supersededBy).toEqual(supersedingRef)

    // ONLY skipped-superseded: an expired occurrence is expiry, not
    // superseding — no field even if a state somehow carried one.
    const expired = buildRunResultEntry(
      { ...makeState('expired-missed', { occurrence }), supersededBy: supersedingRef },
      { workflowName: 'W', recordedAt },
    )
    expect('supersededBy' in expired).toBe(false)
  })
})

/* ------------------------------------------------------------------ */
/* 8.1: history carries the full log; the reporter writes both stores   */
/* ------------------------------------------------------------------ */

describe('recordRunOutcome (task 8.1 + 8.2 over the stores)', () => {
  let clock: FakeClock

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    clock = new FakeClock('2026-11-25T08:05:00.000Z')
  })

  test('the history record keeps the FULL RunState (the log rides along) and the outbox entry matches it', async () => {
    const state = makeState('succeeded', { occurrence: null, log: stepLog() })
    await importWorkflow(makeFetchDoc('wf_rep'))
    const entry = await recordRunOutcome(state, { now: clock.now() })

    const history = await loadRunHistory()
    expect(history).toHaveLength(1)
    const record = history[0]
    expect(record?.state.log).toEqual(stepLog()) // the terminal record did NOT drop the log
    assertLogCarriesNoPageContent(record?.state.log ?? [])

    const outbox = await loadResultOutbox()
    const stored = outbox.find(isRunResultOutboxEntry)
    expect(stored).toEqual(entry)
    expect(stored?.log).toEqual(record?.state.log)
    assertLogCarriesNoPageContent(stored?.log ?? [])
  })

  test('the workflow name is loaded from the workflow store when the caller has no doc', async () => {
    await importWorkflow(makeFetchDoc('wf_rep'))
    await recordRunOutcome(makeState('succeeded', { occurrence: null }), { now: clock.now() })
    const outbox = await loadResultOutbox()
    expect(outbox.find(isRunResultOutboxEntry)?.workflowName).toBe('Fetch wf_rep')
  })

  test('an unknown workflow falls back to the client id — never an empty name', async () => {
    await recordRunOutcome({ ...makeState('failed-and-notified', { occurrence: null }), workflowId: 'wf_gone' }, { now: clock.now() })
    const outbox = await loadResultOutbox()
    expect(outbox.find(isRunResultOutboxEntry)?.workflowName).toBe('wf_gone')
  })
})

/* ------------------------------------------------------------------ */
/* Host-level: the real paths through the runner                        */
/* ------------------------------------------------------------------ */

describe('the runner records contract-complete entries (host harness)', () => {
  let h: HostHarness

  beforeEach(async () => {
    h = await makeHarness()
  })

  test('a succeeded on-demand run: noticeWanted true, the log in history AND outbox, no page content', async () => {
    const doc = makeFetchDoc('wf_ok', [
      { id: 's2', type: 'assert', expect: { textVisible: 'Statements' } },
    ])
    await h.activate(doc)
    const result = await h.host.runOnDemand('wf_ok')
    expect(result.ok).toBe(true)
    await h.host.advanceActive({ type: 'step-completed' }) // drive the second step to its terminal state

    const history = await loadRunHistory()
    const record = history[0]
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.log.length).toBeGreaterThanOrEqual(2)
    assertLogCarriesNoPageContent(record?.state.log ?? [])

    const entry = (await loadResultOutbox()).find(isRunResultOutboxEntry)
    expect(entry?.noticeWanted).toBe(true)
    expect(entry?.finishedAt).toBeTruthy()
    expect(entry?.startedAt).toBe(record?.state.log[0]?.startedAt)
    expect(entry?.scheduledDueTime).toBeNull() // on-demand
    expect(entry?.triggerKind).toBe('on-demand')
    expect(entry?.workflowName).toBe(doc.name)
    expect(entry?.log).toEqual(record?.state.log)
    assertLogCarriesNoPageContent(entry?.log ?? [])
  })

  test('a sign-in WAIT on a scheduled run: finishedAt null, noticeWanted false, scheduledDueTime from the occurrence', async () => {
    // The statements page lacks the expected text and shows a sign-in form.
    const wh = await makeHarness({ pages: [{ urlPrefix: `https://${portalDomain()}/statements`, elements: [], signInSignal: true }] })
    const doc = makeSignInDoc('wf_wait')
    await wh.activate(doc)
    const occurrence = { id: `${doc.id}@2026-11-25T08:00:00.000Z`, dueTimeIso: '2026-11-25T08:00:00.000Z' }
    await wh.host.enqueue(
      makeQueueEntry({
        runId: 'run-wait',
        workflowId: doc.id,
        version: doc.version,
        occurrence,
        trigger: 'scheduled',
        resolvedInputs: {},
        now: wh.clock.now(),
      }),
    )

    const waiting = await loadWaitingRuns()
    expect(waiting.map((run) => run.runId)).toEqual(['run-wait'])

    const entries = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    const waitEntry = entries.find((entry) => entry.summary.status === 'sign-in-requested')
    expect(waitEntry).toBeDefined()
    expect(waitEntry?.finishedAt).toBeNull()
    expect(waitEntry?.noticeWanted).toBe(false)
    expect(waitEntry?.scheduledDueTime).toBe(occurrence.dueTimeIso)
    expect(waitEntry?.triggerKind).toBe('scheduled')
    expect(waitEntry?.workflowName).toBe(doc.name)
    expect(waitEntry?.log.length).toBeGreaterThanOrEqual(1)
    assertLogCarriesNoPageContent(waitEntry?.log ?? [])
  })
})

/* ------------------------------------------------------------------ */
/* Success-notice counting (task 6.1 — design decision 9)               */
/* ------------------------------------------------------------------ */

import { recordApproval, setActiveVersion, saveNoticePref } from '../lib/stores'

/** Import + approve + activate a workflow, so it HAS an approved version to count under. */
async function seedApproved(id: string): Promise<void> {
  const doc = makeFetchDoc(id)
  await importWorkflow(doc)
  await recordApproval(id, 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
  await setActiveVersion(id, 1)
}

describe('success-notice counting (task 6.1): the first two successes notify, later ones do not', () => {
  let clock: FakeClock

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    clock = new FakeClock('2026-11-25T08:05:00.000Z')
  })

  test('a daily job: successes 1 and 2 keep noticeWanted true, successes 3+ are false', async () => {
    await seedApproved('wf_limit')
    for (let count = 1; count <= 3; count++) {
      const state = { ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_limit', runId: `run-limit-${count}` }
      const entry = await recordRunOutcome(state, { now: clock.now() })
      if (count <= 2) expect(entry.noticeWanted).toBe(true)
      else expect(entry.noticeWanted).toBe(false)
    }
    // The stored entries agree with the returns (the flush loop delivers them).
    const stored = (await loadResultOutbox()).filter(isRunResultOutboxEntry).filter((entry) => entry.runId.startsWith('run-limit-'))
    expect(stored.map((entry) => entry.noticeWanted)).toEqual([true, true, false])
  })

  test('the per-workflow toggle ON sends a success notice for every success', async () => {
    await seedApproved('wf_toggle')
    await saveNoticePref('wf_toggle', { successNotices: true })
    for (let count = 1; count <= 4; count++) {
      const state = { ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_toggle', runId: `run-toggle-${count}` }
      const entry = await recordRunOutcome(state, { now: clock.now() })
      expect(entry.noticeWanted).toBe(true)
    }
  })

  test('a new approved version resets the count (task 3.2: successes count per approved version)', async () => {
    const doc = makeFetchDoc('wf_versions')
    await importWorkflow(doc)
    await recordApproval('wf_versions', 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_versions', 1)
    await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_versions', runId: 'run-v1-a' }, { now: clock.now() })
    await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_versions', runId: 'run-v1-b' }, { now: clock.now() })
    // Third success of v1: silenced.
    expect((await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_versions', runId: 'run-v1-c' }, { now: clock.now() })).noticeWanted).toBe(false)

    // A NEW version is approved: the count restarts — the next success notifies.
    await importWorkflow({ ...doc, version: 2 })
    await recordApproval('wf_versions', 2, { requestedOrigins: [], requestedOptionalPermissions: [] })
    await setActiveVersion('wf_versions', 2)
    expect((await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_versions', runId: 'run-v2-a' }, { now: clock.now() })).noticeWanted).toBe(true)
    expect((await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_versions', runId: 'run-v2-b' }, { now: clock.now() })).noticeWanted).toBe(true)
    expect((await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_versions', runId: 'run-v2-c' }, { now: clock.now() })).noticeWanted).toBe(false)
  })

  test('failures, sign-in waits and missed runs keep notifying unconditionally (task 6.2)', async () => {
    await seedApproved('wf_unaffected')
    // Burn the two free successes first: nothing in the failure/miss paths
    // may depend on the counter.
    await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_unaffected', runId: 'run-burn-1' }, { now: clock.now() })
    await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_unaffected', runId: 'run-burn-2' }, { now: clock.now() })

    const failed = await recordRunOutcome({ ...makeState('failed-and-notified', { occurrence: null }), workflowId: 'wf_unaffected' }, { now: clock.now() })
    expect(failed.noticeWanted).toBe(true)
    const missed = await recordRunOutcome(
      { ...makeState('expired-missed', { occurrence: { id: 'wf_unaffected@2026-11-25T08:00:00.000Z', dueTimeIso: '2026-11-25T08:00:00.000Z' } }), workflowId: 'wf_unaffected' },
      { now: clock.now() },
    )
    expect(missed.noticeWanted).toBe(true)
    const duplicate = await recordRunOutcome({ ...makeState('skipped-duplicate', { occurrence: null }), workflowId: 'wf_unaffected' }, { now: clock.now() })
    expect(duplicate.noticeWanted).toBe(true)
    const waiting = await recordRunOutcome(
      { ...makeState('sign-in-requested', { occurrence: null }), workflowId: 'wf_unaffected', waiting: { reason: 'sign-in', stepId: 's1', sinceIso: clock.now().toISOString(), message: 'sign in' } },
      { now: clock.now() },
    )
    expect(waiting.noticeWanted).toBe(false) // a wait is not a notice (unchanged)
    // None of the above touched the success counter (still 2).
    const third = await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_unaffected', runId: 'run-burn-3' }, { now: clock.now() })
    expect(third.noticeWanted).toBe(false)
  })

  test('a replay success never notifies and never counts toward the limit', async () => {
    await seedApproved('wf_replay_count')
    const replay = { ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_replay_count', runId: 'run-replay-1', replay: true as const }
    const entry = await recordRunOutcome(replay, { now: clock.now() })
    expect(entry.noticeWanted).toBe(false)
    // The counter stayed at zero: the next REAL success is the first.
    const real = await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_replay_count', runId: 'run-real-1' }, { now: clock.now() })
    expect(real.noticeWanted).toBe(true)
  })

  test('a success of a workflow with no approved version keeps the built-in flag (defensive)', async () => {
    await importWorkflow(makeFetchDoc('wf_unapproved'))
    const entry = await recordRunOutcome(makeState('succeeded', { occurrence: null }), { now: clock.now() })
    expect(entry.noticeWanted).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Attachments (add-email-file-attachments tasks 2.5-device + 3.2)      */
/* ------------------------------------------------------------------ */

/** An approved workflow whose active doc attaches a file (the email output names the download step). */
async function seedAttachWorkflow(id: string): Promise<void> {
  const doc = makeFetchDoc(id, [
    { id: 's2', type: 'download', effect: 'read', target: { locators: ['css=a.pdf'] }, saveAs: 'statement.pdf', expect: { minBytes: 1 } },
    { id: 's3', type: 'output', kind: 'email_notice', to: 'owner', attach: 's2' },
  ])
  await importWorkflow(doc)
  await recordApproval(id, 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
  await setActiveVersion(id, 1)
}

/** One kept-attachment ref for `runId` (as the download hooks record it). */
async function keepRef(runId: string): Promise<void> {
  await recordStoredAttachment({ runId, stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 1234 })
}

describe('attachment notice policy + outbox entries (add-email-file-attachments)', () => {
  let clock: FakeClock

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    clock = new FakeClock('2026-11-25T08:05:00.000Z')
  })

  test('a workflow with an attach output gets its success notice on EVERY success (task 2.5 device half, design decision 6)', async () => {
    await seedAttachWorkflow('wf_attach')
    // The THIRD success and beyond — beyond SUCCESS_NOTICE_LIMIT — still notify.
    const notices: boolean[] = []
    for (let count = 1; count <= 3; count++) {
      const state = { ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_attach', runId: `run-attach-${count}` }
      notices.push((await recordRunOutcome(state, { now: clock.now() })).noticeWanted === true)
    }
    expect(notices).toEqual([true, true, true])
    // Independent of the user toggle — the default (off) workflow still notifies.
    const prefs = await loadNoticePrefs()
    expect(prefs['wf_attach']?.successNotices).toBeUndefined()
  })

  test('the attach bypass does not leak to workflows without attach: the third success stays capped', async () => {
    await seedApproved('wf_plain')
    const flags: boolean[] = []
    for (let count = 1; count <= 3; count++) {
      const state = { ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_plain', runId: `run-plain-${count}` }
      flags.push((await recordRunOutcome(state, { now: clock.now() })).noticeWanted === true)
    }
    expect(flags).toEqual([true, true, false])
  })

  test('stored refs become attachment-upload entries IMMEDIATELY AFTER the run-result entry (terminal states only)', async () => {
    await seedAttachWorkflow('wf_attach_outbox')
    const runId = 'run-attach-outbox'

    // A WAITING record mid-run enqueues NOTHING (the run may still resume).
    await keepRef(runId)
    await recordRunOutcome(
      { ...makeState('sign-in-requested', { occurrence: null }), workflowId: 'wf_attach_outbox', runId, waiting: { reason: 'sign-in', stepId: 's1', sinceIso: clock.now().toISOString() } },
      { now: clock.now() },
    )
    expect((await loadResultOutbox()).some((entry) => !isRunResultOutboxEntry(entry))).toBe(false)

    // The terminal record enqueues result → attachment, in that order, and consumes the refs.
    await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_attach_outbox', runId }, { now: clock.now() })
    const runEntries = (await loadResultOutbox()).filter((entry) => (entry as { runId?: string }).runId === runId)
    // The waiting entry (from the mid-run record) + the terminal entry + the
    // attachment LAST: the result always reaches the backend before its file.
    expect(runEntries.map((entry) => (isRunResultOutboxEntry(entry) ? 'run-result' : entry.kind))).toEqual(['run-result', 'run-result', 'attachment-upload'])
    const attachment = runEntries[2]
    expect(attachment).toMatchObject({
      kind: 'attachment-upload',
      workflowClientId: 'wf_attach_outbox',
      runId,
      stepId: 's2',
      filename: 'statement.pdf',
      mime: 'application/pdf',
      sizeBytes: 1234,
    })
    // The refs are consumed: a later re-record of the same run cannot double-enqueue.
    expect(await loadStoredAttachments(runId)).toEqual([])
  })

  test('a failed run with kept bytes still uploads them (the terminal record is the once-token)', async () => {
    await seedAttachWorkflow('wf_attach_failed')
    const runId = 'run-attach-failed'
    await keepRef(runId)
    await recordRunOutcome({ ...makeState('failed-and-notified', { occurrence: null }), workflowId: 'wf_attach_failed', runId }, { now: clock.now() })

    const kinds = (await loadResultOutbox()).map((entry) => (isRunResultOutboxEntry(entry) ? 'run-result' : entry.kind))
    expect(kinds).toEqual(['run-result', 'attachment-upload'])
  })

  test('a terminal record without kept refs enqueues no attachment entries', async () => {
    await seedAttachWorkflow('wf_attach_noref')
    await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_attach_noref', runId: 'run-noref' }, { now: clock.now() })
    expect((await loadResultOutbox()).some((entry) => !isRunResultOutboxEntry(entry))).toBe(false)
  })
})
