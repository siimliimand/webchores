/**
 * Replay host tests (tasks 4.1/4.2 of add-recorder, design decisions 8/1).
 *
 * The pure pieces (`buildReplayDoc`, `refuseNonReadOnly`) are tested directly;
 * the acceptance/refusal scenarios drive `startReplayRun` over a REAL host
 * (createHost) with the REAL stores over MemoryDriver and the REAL machine
 * over FakePageAdapter — the same harness shape as runner.test.ts, plus a
 * recording reader fake (the recording store module is parallel work; the
 * reader seam is the contract). The sign-in scenario proves the host rebuilds
 * the transient document from the reader at start time: only the rebuilt doc
 * carries the prepended sign-in check.
 */

import { describe, expect, test } from 'vitest'
import { FakeClock, FakePageAdapter, type FakePageScript } from '@bwa/interpreter'
import { validateWorkflow, type RecordingDocument } from '@bwa/workflow-schema'
import {
  isRunResultOutboxEntry,
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadRunQueue,
  loadSucceededKeys,
  loadWaitingRuns,
  type QueueEntry,
} from '../lib/stores'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { FakeAlarms, FakeBadge, FakePermissions, FakeWindowsTabs, portalDomain, portalOrigins } from './fakes'
import { makeQueueEntry } from './queue'
import { buildReplayDoc, loadReplayDoc, refuseNonReadOnly, startReplayRun, type MappingEntries, type ReplayDeps } from './replay'
import { createHost } from './runner'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const DOWNLOAD_LOCATOR = 'role=button[name="Download"]'
const SHEET_LOCATOR = 'css=#sheet-name'

/** A navigate + a type step (placeholder value) + a click step, all read-only. */
function makeRecording(overrides: Partial<RecordingDocument> = {}): RecordingDocument {
  const base: RecordingDocument = {
    kind: 'recording',
    schema: '1.0',
    id: 'rec_1',
    workflowId: 'wf_replay',
    name: 'Fetch statements',
    capturedAt: '2026-12-01T10:00:00.000Z',
    domains: [portalDomain()],
    inputs: {},
    steps: [
      {
        id: 'nav',
        type: 'navigate',
        url: `https://${portalDomain()}/statements`,
        capture: {
          url: `https://${portalDomain()}/statements`,
          locators: [{ locator: 'css=body', matches: 1 }],
          dataSent: false,
        },
      },
      {
        id: 'type-sheet',
        type: 'type',
        target: { locators: [SHEET_LOCATOR] },
        value: '{{sheet_name}}',
        capture: {
          url: `https://${portalDomain()}/statements`,
          locators: [{ locator: SHEET_LOCATOR, matches: 1 }],
          dataSent: false,
          effectAnswer: 'changes',
          effect: 'read',
          valueInput: 'sheet_name',
        },
      },
      {
        id: 'click-download',
        type: 'click',
        target: { locators: [DOWNLOAD_LOCATOR] },
        capture: {
          url: `https://${portalDomain()}/statements`,
          locators: [{ locator: DOWNLOAD_LOCATOR, matches: 1 }],
          dataSent: false,
          effectAnswer: 'show-only',
          effect: 'read',
        },
      },
    ],
  }
  return { ...base, ...overrides }
}

/** One acting (click) step with the given capture classification. */
function actingStep(
  id: string,
  capture: {
    effect?: 'read' | 'write'
    moneyLocked?: true
    a11y?: { role?: string; name?: string }
    dataSent?: boolean
    effectAnswer?: 'changes' | 'show-only'
  },
): RecordingDocument['steps'] {
  return [
    {
      id,
      type: 'click',
      target: { locators: [DOWNLOAD_LOCATOR] },
      capture: {
        url: `https://${portalDomain()}/statements`,
        locators: [{ locator: DOWNLOAD_LOCATOR, matches: 1 }],
        dataSent: false,
        ...capture,
      },
    },
  ]
}

/** The acting step types — the only steps that carry `effect`. */
function isActingStepType(step: { type: string }): boolean {
  return ['click', 'type', 'select', 'check', 'download'].includes(step.type)
}

/** The one element answers every acting target and carries the page text. */
function portalPageScript(elements: FakePageScript['elements'] = [{ matchLocatorIndex: 0, locators: [SHEET_LOCATOR, DOWNLOAD_LOCATOR], text: 'Statements' }]): FakePageScript[] {
  return [{ urlPrefix: `https://${portalDomain()}/`, elements }]
}

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

async function makeReplayHarness(params: {
  recording: RecordingDocument
  /** The mapping store's per-workflow record (name → captured value + type). */
  mappingEntries?: MappingEntries
  /** Per-name mapping fallback (the same store read name-by-name). */
  mapping?: Record<string, string>
  pages?: FakePageScript[]
  /** Reuse the SAME storage (simulated worker restart). */
  storage?: MemoryDriver
  /** Reuse the SAME windows/tabs (the browser did not restart). */
  browser?: FakeWindowsTabs
  /** Omit the host's recording reader: the honest-degrade scenario. */
  withoutRecordings?: boolean
}) {
  const driver = params.storage ?? new MemoryDriver()
  setStorageDriver(driver)
  const clock = new FakeClock('2026-11-25T08:00:00.000Z')
  const pages = params.pages ?? portalPageScript()
  const adapter = new FakePageAdapter({ pages, clock })
  const alarms = new FakeAlarms()
  const browser = params.browser ?? new FakeWindowsTabs()
  const recordings = {
    load: async (workflowId: string) => (workflowId === params.recording.workflowId ? params.recording : undefined),
  }
  const mappingEntries = params.mappingEntries ?? {}
  const host = createHost({
    adapter,
    now: () => clock.now(),
    alarms,
    permissions: new FakePermissions(portalOrigins()),
    windows: browser.windowsDep,
    tabs: browser.tabsDep,
    badge: new FakeBadge(),
    ...(params.withoutRecordings === true ? {} : { recordings, mappingEntries: async () => mappingEntries }),
  })
  const enqueued: QueueEntry[] = []
  const deps: ReplayDeps = {
    recordings,
    mappingEntries: async () => mappingEntries,
    mappingLookup: async (name) => params.mapping?.[name],
    enqueue: async (entry) => {
      enqueued.push(entry)
      await host.enqueue(entry)
    },
    now: () => clock.now(),
  }
  return { host, adapter, browser, clock, enqueued, deps, driver }
}

/* ------------------------------------------------------------------ */
/* Task 4.2: read-only refusal                                         */
/* ------------------------------------------------------------------ */

describe('task 4.2: only all-read-only recordings replay', () => {
  test('refuseNonReadOnly flags write captures, stored write effects and the money lock, in step order', () => {
    expect(refuseNonReadOnly({ steps: makeRecording().steps })).toBeNull()

    const writeCapture = refuseNonReadOnly({ steps: actingStep('pay-now', { effect: 'write' }) })
    expect(writeCapture).toEqual({ kind: 'write', stepId: 'pay-now' })

    // A stored `write` refuses even when the capture metadata disagrees.
    const storedWrite = refuseNonReadOnly({ steps: actingStep('pay-now', { effect: 'read' }).map((step) => ({ ...step, effect: 'write' as const })) })
    expect(storedWrite).toEqual({ kind: 'write', stepId: 'pay-now' })

    // moneyLocked with no stored effect reports the money lock itself.
    const locked = refuseNonReadOnly({ steps: actingStep('pay-now', { moneyLocked: true }) })
    expect(locked).toEqual({ kind: 'money-locked', stepId: 'pay-now' })
  })

  test('a write step refuses the replay, naming the step; nothing is enqueued', async () => {
    const recording = makeRecording({ steps: actingStep('pay-now', { effect: 'write' }) })
    const h = await makeReplayHarness({ recording })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result).toEqual({
      ok: false,
      error: 'Recording contains a write step "pay-now"; only all-read-only recordings can replay.',
    })
    expect(h.enqueued).toHaveLength(0)
    expect(await loadRunQueue()).toHaveLength(0)
    expect(await loadActiveRun()).toBeNull()
  })

  test('a money-locked step refuses the replay; nothing is enqueued', async () => {
    const recording = makeRecording({ steps: actingStep('pay-now', { effect: 'write', moneyLocked: true }) })
    const h = await makeReplayHarness({ recording })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('pay-now')
    expect(h.enqueued).toHaveLength(0)
    expect(await loadRunQueue()).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* The unanswered effect question gates the replay too (fix tasks      */
/* 3.1/3.3; design decision 3 of fix-offline-and-recorder-review)      */
/* ------------------------------------------------------------------ */

describe('the unanswered effect question blocks the replay', () => {
  test('a data-sent acting step with no answer gets its own refusal kind — decided by needsEffectAnswer', () => {
    expect(refuseNonReadOnly({ steps: actingStep('search', { dataSent: true }) })).toEqual({
      kind: 'unanswered-effect',
      stepId: 'search',
    })
    // The answer settles it: the same step with "show-only" is read-only.
    expect(refuseNonReadOnly({ steps: actingStep('search', { dataSent: true, effectAnswer: 'show-only' }) })).toBeNull()
    // A money lock still reports itself, never the missing answer.
    expect(refuseNonReadOnly({ steps: actingStep('search', { dataSent: true, moneyLocked: true }) })).toEqual({
      kind: 'money-locked',
      stepId: 'search',
    })
  })

  test('a money word in the name asks too; an old lock stays a lock', () => {
    const a11y = { role: 'button', name: 'Payment history' }
    expect(refuseNonReadOnly({ steps: actingStep('history', { a11y }) })).toEqual({ kind: 'unanswered-effect', stepId: 'history' })
    expect(refuseNonReadOnly({ steps: actingStep('history', { a11y, effect: 'read', effectAnswer: 'show-only' }) })).toBeNull()
    expect(refuseNonReadOnly({ steps: actingStep('history', { a11y, moneyLocked: true }) })).toEqual({ kind: 'money-locked', stepId: 'history' })
  })

  test('a data-sent step with no answer refuses the replay, naming the step and the review screen; nothing is enqueued', async () => {
    const recording = makeRecording({ steps: actingStep('search', { dataSent: true }) })
    const h = await makeReplayHarness({ recording })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('"search"')
    expect(result.ok ? '' : result.error).toContain('review screen')
    expect(h.enqueued).toHaveLength(0)
    expect(await loadRunQueue()).toHaveLength(0)
    expect(await loadActiveRun()).toBeNull()
  })

  test('the same step after a "show-only" answer replays and succeeds', async () => {
    // The navigate first (slice keeps the type honest), then the answered click.
    const recording = makeRecording({
      steps: [...makeRecording().steps.slice(0, 1), ...actingStep('search', { dataSent: true, effectAnswer: 'show-only' })],
    })
    expect(refuseNonReadOnly(recording)).toBeNull()
    const h = await makeReplayHarness({ recording })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok, result.ok ? '' : result.error).toBe(true)
    // startRun executed step 0 (navigate); one more step to drive.
    await h.host.advanceActive({ type: 'step-completed' })
    const state = (await loadRunHistory())[0]?.state
    expect(state?.status).toBe('succeeded')
    expect(state?.log.map((step) => step.stepId)).toEqual(['nav', 'search'])
  })
})

/* ------------------------------------------------------------------ */
/* buildReplayDoc (pure): the transient run document                   */
/* ------------------------------------------------------------------ */

describe('buildReplayDoc', () => {
  test('strips capture, keeps the schema-1 steps verbatim, and synthesizes the minimal expect/effect the validator demands', () => {
    const built = buildReplayDoc(makeRecording({ inputs: { sheet_name: { type: 'text' } } }))
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const doc = built.doc
    expect(doc).toEqual({
      id: 'wf_replay',
      schema: '1.0',
      version: 1,
      name: 'Fetch statements',
      kind: 'fetch',
      permissions: { domains: [portalDomain()], writes: false },
      inputs: { sheet_name: { type: 'text' } },
      steps: [
        // navigate: expect synthesized to the empty check set.
        { id: 'nav', type: 'navigate', url: `https://${portalDomain()}/statements`, expect: {} },
        // type: effect taken from the capture answer ('read'), placeholder kept.
        { id: 'type-sheet', type: 'type', effect: 'read', target: { locators: [SHEET_LOCATOR] }, value: '{{sheet_name}}', expect: {} },
        // click: effect taken from the capture answer ('read').
        { id: 'click-download', type: 'click', effect: 'read', target: { locators: [DOWNLOAD_LOCATOR] }, expect: {} },
      ],
    })
    // The one validator the interpreter re-runs at start accepts it.
    expect(validateWorkflow(doc).ok).toBe(true)
  })

  test('a captured acting step with NO capture.effect (the real capture shape) defaults to read and replays', async () => {
    // recorder/session.ts buildActionStep stores NO `capture.effect` on
    // acting steps unless the money wording locked them — the shape every
    // fresh recording actually has. The documented 'read' default must
    // therefore apply to the ABSENT effect: writes and money locks are
    // already refused upstream by refuseNonReadOnly (task 4.2), so anything
    // that reaches the rebuild is read-only.
    const withoutEffect = makeRecording().steps.map((step) => {
      const capture = { ...step.capture }
      delete capture.effectAnswer
      delete capture.effect
      return { ...step, capture }
    })
    const recording = makeRecording({ inputs: { sheet_name: { type: 'text' } }, steps: withoutEffect })
    expect(recording.steps.every((step) => step.capture.effect === undefined)).toBe(true)
    expect(refuseNonReadOnly(recording)).toBeNull()

    // The rebuilt document carries the default…
    const built = buildReplayDoc(recording)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.doc.steps.filter(isActingStepType)).toEqual([
      { id: 'type-sheet', type: 'type', effect: 'read', target: { locators: [SHEET_LOCATOR] }, value: '{{sheet_name}}', expect: {} },
      { id: 'click-download', type: 'click', effect: 'read', target: { locators: [DOWNLOAD_LOCATOR] }, expect: {} },
    ])
    expect(validateWorkflow(built.doc).ok).toBe(true) // EFFECT_MISSING without the default

    // …and the replay is accepted and succeeds through the real queue.
    const h = await makeReplayHarness({ recording, mappingEntries: { sheet_name: { value: 'Q4 Summary', type: 'text' } } })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok, result.ok ? '' : result.error).toBe(true)
    await h.host.advanceActive({ type: 'step-completed' })
    await h.host.advanceActive({ type: 'step-completed' })
    const state = (await loadRunHistory())[0]?.state
    expect(state?.status).toBe('succeeded')
    expect(state?.log.map((step) => step.stepId)).toEqual(['nav', 'type-sheet', 'click-download'])
  })

  test('decision 6 masking: unmarked placeholders get synthetic inputs from the mapping record — recording untouched, doc runnable', () => {
    const recording = makeRecording() // sheet_name is NOT a declared input
    const entries: MappingEntries = {
      sheet_name: { value: 'Q4 Summary', type: 'text' },
      stale_entry: { value: 'unused', type: 'text' }, // no step references it
    }
    const built = buildReplayDoc(recording, entries)
    expect(built.ok).toBe(true)
    if (!built.ok) return

    // The TRANSIENT document declares the synthetic input ({ type } only, no
    // default — the value arrives as the run's override)…
    expect(built.doc.inputs).toEqual({ sheet_name: { type: 'text' } })
    // …the RECORDING document itself stays untouched…
    expect(recording.inputs).toEqual({})
    // …and the doc passes the one validator the interpreter re-runs.
    expect(validateWorkflow(built.doc).ok).toBe(true)
  })

  test('a declared input is never shadowed by the mapping record', () => {
    const recording = makeRecording({ inputs: { sheet_name: { type: 'text', default: 'declared-default' } } })
    const built = buildReplayDoc(recording, { sheet_name: { value: 'captured', type: 'text' } })
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.doc.inputs).toEqual({ sheet_name: { type: 'text', default: 'declared-default' } })
  })

  test('sign-in suspension prepends the post-sign-in check with onFail request_sign_in', () => {
    const built = buildReplayDoc(
      makeRecording({
        inputs: { sheet_name: { type: 'text' } },
        signInSuspended: true,
        postSignInUrl: `https://${portalDomain()}/statements`,
        postSignInTitle: 'Statements',
      }),
    )
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const [first] = built.doc.steps
    expect(first).toEqual({
      id: 'sign-in-check',
      type: 'navigate',
      url: `https://${portalDomain()}/statements`,
      expect: { textVisible: 'Statements' },
      onFail: 'request_sign_in',
    })
  })

  test('a suspended sign-in without a stored post-sign-in URL refuses', () => {
    const built = buildReplayDoc(makeRecording({ signInSuspended: true }))
    expect(built.ok).toBe(false)
    if (built.ok) return
    expect(built.error).toContain('post-sign-in URL')
  })
})

/* ------------------------------------------------------------------ */
/* startReplayRun: refusal paths                                       */
/* ------------------------------------------------------------------ */

describe('startReplayRun refusals', () => {
  test('no recording for the id refuses', async () => {
    const h = await makeReplayHarness({ recording: makeRecording() })
    const result = await startReplayRun('wf_other', h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('No recording exists for workflow "wf_other"')
    expect(h.enqueued).toHaveLength(0)
  })

  test('a placeholder with NO mapping entry and NOT declared refuses — truly unresolvable', async () => {
    const recording = makeRecording() // sheet_name is neither declared nor captured
    const h = await makeReplayHarness({ recording, mappingEntries: {}, mapping: {} })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('{{sheet_name}}')
    expect(result.ok ? '' : result.error).toContain('no declared input and no captured value')
    expect(h.enqueued).toHaveLength(0)
    expect(await loadRunQueue()).toHaveLength(0)
  })

  test('a declared input with neither default nor captured value refuses', async () => {
    const recording = makeRecording({ inputs: { sheet_name: { type: 'text' } } })
    const h = await makeReplayHarness({ recording, mappingEntries: {}, mapping: {} })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.error).toContain('no input default and no captured value')
    expect(h.enqueued).toHaveLength(0)
  })
})

/* ------------------------------------------------------------------ */
/* startReplayRun: acceptance through the real queue + machine         */
/* ------------------------------------------------------------------ */

describe('startReplayRun acceptance (ordinary on-demand run)', () => {
  test('accepted: entry marked replay, resolvedInputs merged from input defaults + mapping store, run succeeds with the normal per-step log', async () => {
    // `account` is a declared input with a default; `sheet_name` is an
    // UNMARKED masked value (decision 6): no declared input, value only in
    // the mapping store.
    const recording = makeRecording({ inputs: { account: { type: 'text', default: 'main' } } })
    const h = await makeReplayHarness({
      recording,
      mappingEntries: { sheet_name: { value: 'Q4 Summary', type: 'text' } },
    })

    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(true)

    // The queue entry: ordinary on-demand shape, additively marked.
    const entry = h.enqueued[0]
    expect(entry?.replay).toBe(true)
    expect(entry?.trigger).toBe('on-demand')
    expect(entry?.occurrence).toBeNull()
    expect(entry?.resolvedInputs).toEqual({ account: 'main', sheet_name: 'Q4 Summary' })

    // startRun executed step 0; two more steps to drive.
    expect((await loadActiveRun())?.status).toBe('running')
    await h.host.advanceActive({ type: 'step-completed' })
    await h.host.advanceActive({ type: 'step-completed' })

    // The replayed recording SUCCEEDED through the real machine.
    expect(await loadActiveRun()).toBeNull()
    expect(h.adapter.openedUrls).toEqual([`https://${portalDomain()}/statements`])
    const history = await loadRunHistory()
    expect(history).toHaveLength(1)
    const state = history[0]?.state
    expect(state?.status).toBe('succeeded')
    expect(state?.replay).toBe(true) // the additive marker rode the run state
    expect(state?.log.map((step) => step.stepId)).toEqual(['nav', 'type-sheet', 'click-download'])
    expect(state?.log[1]?.locatorMatched).toBe(SHEET_LOCATOR) // the normal matched-locator log

    // Idempotency: no idempotencyKey on the transient doc — no succeeded key
    // recorded, so replays neither dedupe nor pollute the duplicate gate.
    expect(await loadSucceededKeys()).toEqual([])

    // Fix 2: a replay is a diagnostic replay (design decision 8) — its
    // result is recorded (history + outbox) but never emailed as a normal
    // run notice.
    const outbox = (await loadResultOutbox()).filter(isRunResultOutboxEntry)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.noticeWanted).toBe(false)
    expect(outbox[0]?.workflowName).toBe('Fetch statements') // the recording's name
  })

  test('an unmarked masked value replays: resolvedInputs carry the captured value, the transient doc declares the synthetic input', async () => {
    // NOTHING declared — the placeholder lives only in the mapping store.
    const recording = makeRecording({ inputs: {}, steps: makeRecording().steps.slice(0, 2) })
    const h = await makeReplayHarness({
      recording,
      mappingEntries: { sheet_name: { value: 'March 2026', type: 'text' } },
    })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(true)
    expect(h.enqueued[0]?.resolvedInputs).toEqual({ sheet_name: 'March 2026' })

    // startRun executed step 0 (navigate); one more step to drive.
    await h.host.advanceActive({ type: 'step-completed' })
    const state = (await loadRunHistory())[0]?.state
    expect(state?.status).toBe('succeeded') // startRun validation passed with the synthetic input

    // And the start-time rebuild (host deps seam) declares it too.
    const rebuilt = await loadReplayDoc(
      recording.workflowId,
      { load: async () => recording },
      async () => ({ sheet_name: { value: 'March 2026', type: 'text' } }),
    )
    expect(rebuilt?.inputs).toEqual({ sheet_name: { type: 'text' } })
  })

  test('a month input default resolves against the injected clock through the production helper', async () => {
    // No placeholder in the steps: only the navigate step, so the month input
    // resolves purely from its default.
    const recording = makeRecording({
      inputs: { month: { type: 'month', default: 'previous_month' } },
      steps: makeRecording().steps.slice(0, 1),
    })
    const h = await makeReplayHarness({ recording })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(true)
    // FakeClock is at 2026-11-25 → the previous calendar month.
    expect(h.enqueued[0]?.resolvedInputs).toEqual({ month: '2026-10' })
  })

  test('a captured mapping value outranks the input default (the captured value is what was typed)', async () => {
    const recording = makeRecording({
      inputs: { month: { type: 'month', default: 'previous_month' } },
      steps: makeRecording().steps.slice(0, 1),
    })
    const h = await makeReplayHarness({ recording, mappingEntries: { month: { value: '2026-07', type: 'month' } } })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(true)
    expect(h.enqueued[0]?.resolvedInputs).toEqual({ month: '2026-07' })
  })

  test('the per-name mapping seam covers a DECLARED input the record does not carry', async () => {
    const recording = makeRecording({ inputs: { sheet_name: { type: 'text' } } })
    const h = await makeReplayHarness({ recording, mappingEntries: {}, mapping: { sheet_name: 'From lookup' } })
    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(true)
    expect(h.enqueued[0]?.resolvedInputs).toEqual({ sheet_name: 'From lookup' })
  })
})

/* ------------------------------------------------------------------ */
/* Sign-in suspension: the rebuilt doc starts with the request         */
/* ------------------------------------------------------------------ */

describe('sign-in suspension during capture', () => {
  test('the replay run starts with the sign-in check: a missing session raises a sign-in request like any workflow run', async () => {
    // The post-sign-in page lacks the expected title AND shows a sign-in form.
    const pages: FakePageScript[] = [
      { urlPrefix: `https://${portalDomain()}/statements`, elements: [], signInSignal: true },
    ]
    const recording = makeRecording({
      signInSuspended: true,
      postSignInUrl: `https://${portalDomain()}/statements`,
      postSignInTitle: 'Statements',
      steps: makeRecording().steps.slice(0, 1), // the check is what matters here
    })
    const h = await makeReplayHarness({ recording, pages })

    const result = await startReplayRun(recording.workflowId, h.deps)
    expect(result.ok).toBe(true)

    const waiting = await loadWaitingRuns()
    expect(waiting).toHaveLength(1)
    const run = waiting[0]
    expect(run?.status).toBe('sign-in-requested')
    expect(run?.waiting?.reason).toBe('sign-in')
    expect(run?.replay).toBe(true)
    // ONLY the rebuilt transient document carries the prepended check —
    // this log entry proves the host rebuilt the doc from the reader.
    expect(run?.log[0]?.stepId).toBe('sign-in-check')
  })
})

/* ------------------------------------------------------------------ */
/* The queue/runner accepts a replay entry                             */
/* ------------------------------------------------------------------ */

describe('the queue/runner and replay entries', () => {
  test('a host without a recording reader rejects a replay entry honestly and stays usable', async () => {
    const h = await makeReplayHarness({ recording: makeRecording(), withoutRecordings: true })
    const entry: QueueEntry = {
      ...makeQueueEntry({
        runId: 'run-R',
        workflowId: 'wf_replay',
        version: 1,
        occurrence: null,
        trigger: 'on-demand',
        resolvedInputs: {},
        now: h.clock.now(),
      }),
      replay: true,
    }
    await h.host.enqueue(entry)
    expect(await loadActiveRun()).toBeNull()
    expect(await loadRunQueue()).toHaveLength(0) // rejected entries dequeue
    const history = await loadRunHistory()
    expect(history[0]?.state.status).toBe('failed-and-notified')
    expect(history[0]?.state.failure?.code).toBe('REPLAY_RECORDING_MISSING')
  })

  test('a queued replay run survives a service-worker restart: the doc rebuilds from the recording store', async () => {
    // Two steps (navigate + click, no placeholder): the run is still in flight after start.
    const base = makeRecording()
    const recording = makeRecording({ steps: base.steps.filter((step) => step.id !== 'type-sheet') })
    const h1 = await makeReplayHarness({ recording })
    const result = await startReplayRun(recording.workflowId, h1.deps)
    expect(result.ok).toBe(true)
    const runId = h1.enqueued[0]?.runId ?? ''
    expect((await loadActiveRun())?.runId).toBe(runId) // step 0 executed, run in flight
    // The real adapter registers the run's tab; the fake needs the explicit
    // registration (the browser "kept" the tab across the worker restart).
    await h1.host.automation.openTab(`https://${portalDomain()}/statements`, runId)

    // --- simulated worker death: a brand-new Host over the SAME storage ---
    const h2 = await makeReplayHarness({ recording, storage: h1.driver, browser: h1.browser })
    expect((await loadActiveRun())?.runId).toBe(runId) // active run persisted
    // The tab carried the page the run was reading (chrome keeps it alive):
    // the new adapter re-opens it, exactly like runner.test.ts's restart.
    await h2.adapter.openPage(`https://${portalDomain()}/statements`)
    await h2.host.recoverRuns() // tab alive → resume; the doc rebuilds from the reader

    const history = await loadRunHistory()
    const record = history.find((entry) => entry.runId === runId)
    expect(record?.state.status).toBe('succeeded')
    expect(record?.state.replay).toBe(true)
    expect(record?.state.log.map((step) => step.stepId)).toEqual(['nav', 'click-download'])
  })
})
