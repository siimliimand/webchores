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

  test('a waiting state with a page origin carries waitingOrigin; terminal states never do (add-soak-evidence-report task 1.1)', () => {
    const entry = buildRunResultEntry(
      makeState('sign-in-requested', {
        occurrence,
        log: stepLog(),
        waiting: { reason: 'sign-in', stepId: 's1', sinceIso: recordedAt, origin: 'https://bank.example' },
      }),
      { workflowName: 'Monthly statement', recordedAt },
    )
    expect(entry.waitingOrigin).toBe('https://bank.example')

    // The origin comes from state.waiting, which only a waiting state has —
    // a succeeded run (or a wait whose page could not be read) carries none.
    const succeeded = buildRunResultEntry(makeState('succeeded', { occurrence, log: stepLog() }), {
      workflowName: 'Monthly statement',
      recordedAt,
    })
    expect('waitingOrigin' in succeeded).toBe(false)
    const originless = buildRunResultEntry(
      makeState('ask-human', { occurrence, log: stepLog(), waiting: { reason: 'question', stepId: 's1', sinceIso: recordedAt } }),
      { workflowName: 'Monthly statement', recordedAt },
    )
    expect('waitingOrigin' in originless).toBe(false)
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

import {
  flushAutonomyFor,
  loadAutonomyEvents,
  loadAutonomyState,
  loadTestCasesFor,
  recordApproval,
  saveAutonomyState,
  saveNoticePref,
  saveRating,
  setActiveVersion,
} from '../lib/stores'

/** Import + approve + activate a workflow, so it HAS an approved version to decide under. */
async function seedApproved(id: string): Promise<void> {
  const doc = makeFetchDoc(id)
  await importWorkflow(doc)
  await recordApproval(id, 1, { requestedOrigins: [], requestedOptionalPermissions: [] })
  await setActiveVersion(id, 1)
}

/** A succeeded state for a workflow other than the fixtures' default wf_rep. */
function success(workflowId: string, runId: string): RunState {
  return { ...makeState('succeeded', { occurrence: null }), workflowId, runId }
}

describe('success notices follow the autonomy level (task 2.1, design decision 8)', () => {
  let clock: FakeClock

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    clock = new FakeClock('2026-11-25T08:05:00.000Z')
  })

  test('a newly approved workflow starts at level 0 (the approval rules ran) and every success notifies', async () => {
    await seedApproved('wf_l0')
    expect((await loadAutonomyState('wf_l0')).level).toBe(0)
    expect((await recordRunOutcome(success('wf_l0', 'run-l0-1'), { now: clock.now() })).noticeWanted).toBe(true)
    expect((await recordRunOutcome(success('wf_l0', 'run-l0-2'), { now: clock.now() })).noticeWanted).toBe(true)
  })

  test('level 2 notifies EVERY success — the tenth included (the first-two stopgap limit is gone)', async () => {
    await seedApproved('wf_l2')
    await saveAutonomyState('wf_l2', { level: 2, cleanStreak: 0, since: clock.now().toISOString() })
    const flags: boolean[] = []
    for (let count = 1; count <= 10; count++) {
      flags.push((await recordRunOutcome(success('wf_l2', `run-l2-${count}`), { now: clock.now() })).noticeWanted === true)
    }
    expect(flags).toEqual(Array.from({ length: 10 }, () => true))
  })

  test('level 3 is silent on success unless the per-workflow toggle is on', async () => {
    await seedApproved('wf_l3')
    await saveAutonomyState('wf_l3', { level: 3, cleanStreak: 5, since: clock.now().toISOString() })
    expect((await recordRunOutcome(success('wf_l3', 'run-l3-quiet'), { now: clock.now() })).noticeWanted).toBe(false)
    // The toggle forces them back on (design decision 8: toggle on → true).
    await saveNoticePref('wf_l3', { successNotices: true })
    expect((await recordRunOutcome(success('wf_l3', 'run-l3-toggle'), { now: clock.now() })).noticeWanted).toBe(true)
  })

  test('a workflow with no autonomy entry reads as the task-1.1 default (level 2) and notifies', async () => {
    // import + activate WITHOUT an approval record: no autonomy entry exists
    // (this is how the fakes' `activate` prepares workflows — the migration
    // default must behave like level 2 without materialising a write).
    await importWorkflow(makeFetchDoc('wf_migrate'))
    await setActiveVersion('wf_migrate', 1)
    expect((await loadAutonomyState('wf_migrate')).level).toBe(2)
    expect((await recordRunOutcome(success('wf_migrate', 'run-mig-1'), { now: clock.now() })).noticeWanted).toBe(true)
  })

  test('failure, missed-run and duplicate notices always go out — even at level 3; a wait stays quiet', async () => {
    await seedApproved('wf_always')
    await saveAutonomyState('wf_always', { level: 3, cleanStreak: 0, since: clock.now().toISOString() })
    const failed = await recordRunOutcome({ ...makeState('failed-and-notified', { occurrence: null }), workflowId: 'wf_always' }, { now: clock.now() })
    expect(failed.noticeWanted).toBe(true)
    const missed = await recordRunOutcome(
      { ...makeState('expired-missed', { occurrence: { id: 'wf_always@2026-11-25T08:00:00.000Z', dueTimeIso: '2026-11-25T08:00:00.000Z' } }), workflowId: 'wf_always' },
      { now: clock.now() },
    )
    expect(missed.noticeWanted).toBe(true)
    const duplicate = await recordRunOutcome({ ...makeState('skipped-duplicate', { occurrence: null }), workflowId: 'wf_always' }, { now: clock.now() })
    expect(duplicate.noticeWanted).toBe(true)
    const waiting = await recordRunOutcome(
      { ...makeState('sign-in-requested', { occurrence: null }), workflowId: 'wf_always', waiting: { reason: 'sign-in', stepId: 's1', sinceIso: clock.now().toISOString() } },
      { now: clock.now() },
    )
    expect(waiting.noticeWanted).toBe(false) // a wait is not a notice (unchanged)
  })

  test('an attach output notifies on every success at ANY level; a plain workflow at level 3 stays silent', async () => {
    // Attach workflow approved and parked at level 3: the file is still wanted.
    await seedAttachWorkflow('wf_attach_level3')
    await saveAutonomyState('wf_attach_level3', { level: 3, cleanStreak: 5, since: clock.now().toISOString() })
    const attachFlags: boolean[] = []
    for (let count = 1; count <= 3; count++) {
      attachFlags.push(
        (await recordRunOutcome({ ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_attach_level3', runId: `run-attach-l3-${count}` }, { now: clock.now() }))
          .noticeWanted === true,
      )
    }
    expect(attachFlags).toEqual([true, true, true])
    expect((await loadNoticePrefs())['wf_attach_level3']?.successNotices).toBeUndefined() // no toggle involved

    // The attach bypass does not leak: a plain workflow at level 3 stays quiet.
    await seedApproved('wf_plain_l3')
    await saveAutonomyState('wf_plain_l3', { level: 3, cleanStreak: 5, since: clock.now().toISOString() })
    expect((await recordRunOutcome(success('wf_plain_l3', 'run-plain-l3'), { now: clock.now() })).noticeWanted).toBe(false)
  })

  test('a replay success never notifies and never feeds the engine (skipped entirely)', async () => {
    await seedApproved('wf_replay_n')
    const replay = { ...success('wf_replay_n', 'run-replay-9'), replay: true as const }
    expect((await recordRunOutcome(replay, { now: clock.now() })).noticeWanted).toBe(false)
    const state = await loadAutonomyState('wf_replay_n')
    expect(state.pending).toBeUndefined() // no clean candidate parked
    expect((await loadAutonomyEvents())['wf_replay_n']).toHaveLength(1) // only the approval's reset
  })
})

describe('recordRunOutcome feeds the level engine + captures failed-run cases (tasks 1.3 + 3.2)', () => {
  let clock: FakeClock

  beforeEach(() => {
    setStorageDriver(new MemoryDriver())
    clock = new FakeClock('2026-11-25T08:05:00.000Z')
  })

  test('a failed run at level 2 drops to level 0 and the event names the run', async () => {
    await seedApproved('wf_feed')
    await saveAutonomyState('wf_feed', { level: 2, cleanStreak: 3, since: clock.now().toISOString() })
    await recordRunOutcome({ ...makeState('failed-and-notified', { occurrence: null }), workflowId: 'wf_feed', runId: 'run-feed-1' }, { now: clock.now() })
    expect(await loadAutonomyState('wf_feed')).toMatchObject({ level: 0, cleanStreak: 0, reason: 'run run-feed-1 failed' })
    // The approval's `reset` event is already in the log; the demotion is appended after it.
    const events = (await loadAutonomyEvents())['wf_feed'] ?? []
    expect(events.at(-1)).toEqual({ at: clock.now().toISOString(), kind: 'demote', from: 2, to: 0, reason: 'run run-feed-1 failed' })
  })

  test('a failed run is captured as a test case expecting the new version to SUCCEED on the same inputs', async () => {
    await importWorkflow(makeFetchDoc('wf_case'))
    const occurrence = { id: 'wf_case@2026-11-01T08:00:00.000Z', dueTimeIso: '2026-11-01T08:00:00.000Z' }
    const failed = {
      ...makeState('failed-and-notified', { occurrence }),
      workflowId: 'wf_case',
      runId: 'run-case-1',
      failure: { code: 'check-failed', stepId: 's2', message: 'the October row is missing' },
      resolvedInputs: { month: '2026-10' },
      vars: { row: 'October 2026' },
    }
    await recordRunOutcome(failed, { now: clock.now() })

    const cases = await loadTestCasesFor('wf_case')
    expect(cases).toHaveLength(1)
    expect(cases[0]).toMatchObject({
      id: 'run-case-1:failed-run',
      workflowId: 'wf_case',
      runId: 'run-case-1',
      version: 1, // the record's active version (makeFetchDoc's)
      dueTimeIso: occurrence.dueTimeIso,
      origin: 'failed-run',
      inputs: { month: '2026-10' },
      outcome: {
        status: 'failed-and-notified',
        failingStepId: 's2',
        failureCode: 'check-failed',
        failureMessage: 'the October row is missing',
        extractedValues: { row: 'October 2026' },
      },
      expect: { mustSucceed: true },
      active: true,
    })
    expect(cases[0]?.expect.mustNotReproduce).toBeUndefined() // nothing was flagged yet
  })

  test('skipped / expired / stopped runs neither count nor demote nor capture; an ask-human pause demotes', async () => {
    await seedApproved('wf_neutral')
    await saveAutonomyState('wf_neutral', { level: 2, cleanStreak: 1, since: clock.now().toISOString() })
    for (const status of ['skipped-duplicate', 'expired-missed', 'stopped-by-user'] as const) {
      await recordRunOutcome({ ...makeState(status, { occurrence: null }), workflowId: 'wf_neutral', runId: `run-neutral-${status}` }, { now: clock.now() })
    }
    expect(await loadAutonomyState('wf_neutral')).toMatchObject({ level: 2, cleanStreak: 1 }) // untouched
    // Only the approval's `reset` event exists — the neutral outcomes added none.
    expect((await loadAutonomyEvents())['wf_neutral']).toHaveLength(1)

    // An ask-human pause is not clean (design decision 3): one rung down.
    await recordRunOutcome(
      { ...makeState('ask-human', { occurrence: null }), workflowId: 'wf_neutral', runId: 'run-neutral-ask', waiting: { reason: 'question', stepId: 's1', sinceIso: clock.now().toISOString() } },
      { now: clock.now() },
    )
    expect(await loadAutonomyState('wf_neutral')).toMatchObject({ level: 0, cleanStreak: 0 })
  })

  test('a replay failure captures nothing and changes no level (design decision 6)', async () => {
    await seedApproved('wf_replay_case')
    await saveAutonomyState('wf_replay_case', { level: 2, cleanStreak: 1, since: clock.now().toISOString() })
    const replayFailure = {
      ...makeState('failed-and-notified', { occurrence: null }),
      workflowId: 'wf_replay_case',
      runId: 'run-replay-case-1',
      failure: { code: 'STEP_FAILED', message: 'nope' },
      replay: true as const,
    }
    await recordRunOutcome(replayFailure, { now: clock.now() })
    expect(await loadTestCasesFor('wf_replay_case')).toEqual([])
    expect(await loadAutonomyState('wf_replay_case')).toMatchObject({ level: 2, cleanStreak: 1 })
    expect((await loadAutonomyEvents())['wf_replay_case']).toHaveLength(1) // only the approval's reset
  })

  test('two unrated successes at level 0 park as pending, then the 24-hour flush promotes (design decision 4)', async () => {
    await seedApproved('wf_slow') // level 0
    await recordRunOutcome(success('wf_slow', 'run-slow-1'), { now: clock.now() })
    clock.set('2026-11-25T09:05:00.000Z') // an hour later
    await recordRunOutcome(success('wf_slow', 'run-slow-2'), { now: clock.now() })
    expect(await loadAutonomyState('wf_slow')).toMatchObject({ level: 0, cleanStreak: 0 }) // not yet

    clock.set('2026-11-26T10:05:00.000Z') // past both candidates' 24-hour grace
    const flushed = await flushAutonomyFor('wf_slow', clock.now().toISOString())
    expect(flushed.level).toBe(2)
    expect(flushed.cleanStreak).toBe(0) // the trial ended; the quiet count starts fresh
    expect(flushed.pending).toBeUndefined()
  })

  test('an unrated success parks; a later needs-fix rating for it demotes (no double counting)', async () => {
    await seedApproved('wf_rating')
    await saveAutonomyState('wf_rating', { level: 2, cleanStreak: 0, since: clock.now().toISOString() })
    await recordRunOutcome(success('wf_rating', 'run-rate-1'), { now: clock.now() })
    expect((await loadAutonomyState('wf_rating')).pending).toHaveLength(1)
    // The user rates the run needs-fix (the rating sheet, task 3.1 → saveRating).
    await saveRating({ runId: 'run-rate-1', workflowId: 'wf_rating', version: 1, verdict: 'needs-fix', at: clock.now().toISOString() })
    const rated = await loadAutonomyState('wf_rating')
    expect(rated.level).toBe(0)
    expect(rated.cleanStreak).toBe(0)
    expect(rated.pending).toBeUndefined()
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
    // Every success notifies regardless of the level the workflow is at.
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

  test('the attach bypass does not leak to workflows without attach: a plain workflow at level 3 stays capped silent', async () => {
    await seedApproved('wf_plain')
    // Park the plain workflow at level 3 (quiet): without attach output and
    // without the toggle, successes stay silent — while the attach workflow
    // above would keep notifying at the same level.
    await saveAutonomyState('wf_plain', { level: 3, cleanStreak: 5, since: clock.now().toISOString() })
    const flags: boolean[] = []
    for (let count = 1; count <= 3; count++) {
      const state = { ...makeState('succeeded', { occurrence: null }), workflowId: 'wf_plain', runId: `run-plain-${count}` }
      flags.push((await recordRunOutcome(state, { now: clock.now() })).noticeWanted === true)
    }
    expect(flags).toEqual([false, false, false])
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
