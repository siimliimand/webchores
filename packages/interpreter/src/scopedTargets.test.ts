/**
 * Engine tests for harden-run-correctness group 2 (tasks 2.1–2.5), driven
 * through the fake adapter with an injected clock:
 *
 * - task 2.1 — a locator matching more than one visible element ends the
 *   step with AMBIGUOUS_MATCH naming the locator and the count; no
 *   fall-through to later locators.
 * - task 2.2 — uniqueness applies to acting steps and single-value
 *   `extract`/`assert`; a list `extract`'s `within` container must be
 *   unique while its rows are the expected multiplicity.
 * - task 2.3 — `within` resolves exactly one container (role + interpolated
 *   containsText) first; several containers are an ambiguity, none a
 *   not-found miss; the locators then resolve inside it.
 * - task 2.4 — `onFailure.then`: `pause_and_notify` surfaces `pauseSchedule`
 *   on the failed run state; `stop`/absent leave it unset; watchdog,
 *   refusal and interruption endings never set it.
 */
import { describe, expect, test } from 'vitest'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { FakePageAdapter, fakeDownloadHooks, type FakePageScript } from './fakeAdapter'
import { LIST_URL, makeAdapter, makeDoc, makeState } from './testSupport'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { DownloadOutcome } from './adapter'

const OK_INPUTS = { month_input: '2026-02' }
const BASE_TEXT = { text: 'Statements for February' }

const LINK = 'role=link[name=Download]'
const OCT_URL = `${LIST_URL}/files/statement-2026-10.pdf`
const NOV_URL = `${LIST_URL}/files/statement-2026-11.pdf`

/** The fixture portal's table shape: a "Download" link in EVERY row. */
function tablePage(): FakePageScript {
  return {
    urlPrefix: LIST_URL,
    elements: [
      BASE_TEXT,
      // The rows are the `within` containers (role + contained text).
      { id: 'row-oct', role: 'row', text: 'October 2026' },
      { id: 'row-nov', role: 'row', text: 'November 2026' },
      { id: 'row-dec', role: 'row', text: 'December 2026' },
      // A link per row, all answering the SAME locator. November is
      // declared FIRST so a dispatch that ignored the scope would click
      // the wrong row's link.
      { inside: 'row-nov', locators: [LINK], onEvent: { goto: NOV_URL } },
      { inside: 'row-oct', locators: [LINK], onEvent: { goto: OCT_URL } },
      { inside: 'row-dec', locators: [LINK] },
    ],
  }
}

const TABLE_INPUTS = {
  month_input: { type: 'month', required: true },
  month_label: { type: 'text' },
} as const

function opts(adapter: FakePageAdapter) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

/** Drives the machine until the run settles. */
async function runAll(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter, inputs: Record<string, string> = OK_INPUTS): Promise<RunState> {
  let current = state
  if (current.status === 'queued') {
    current = await startRun(doc, inputs, current, opts(adapter))
  }
  for (let guard = 0; guard < 100; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
  }
  return current
}

const DOWNLOAD_OK: DownloadOutcome = {
  ok: true,
  method: 'blob-catch', // requiresClick defaults to true: the engine clicks the target
  bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  metadata: { mimeType: 'application/pdf', bytes: 4 },
}

// ---------------------------------------------------------------------------
// Task 2.1: ambiguity ends the step, no fall-through
// ---------------------------------------------------------------------------

describe('ambiguity ends the step (task 2.1)', () => {
  test('a download link in every row fails without `within`, naming the locator and the count; no file', async () => {
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        {
          id: 'pull',
          type: 'download',
          effect: 'read',
          target: { locators: [LINK] },
          saveAs: 'statement.pdf',
          expect: { elementPresent: LINK, timeoutMs: 5000 },
        },
      ],
      { inputs: { ...TABLE_INPUTS } },
    )
    const hooks = fakeDownloadHooks(DOWNLOAD_OK)
    const { adapter } = makeAdapter([tablePage()])
    adapter.downloads = hooks
    const state = await runAll(makeState(), doc, adapter)

    // add-repair-flow (task 1.2): the ambiguity is the page having changed —
    // the run WAITS for repair instead of failing-and-notifying.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.failure?.stepId).toBe('pull')
    expect(state.failure?.message).toContain(LINK)
    expect(state.failure?.message).toContain('3 visible elements')
    // No file: the download hooks were never armed (spec scenario).
    expect(hooks.armedMethods).toEqual([])
    // The step log records the locator string + count (log-safe).
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
    expect(entry?.warnings?.some((w) => w.includes(`locator "${LINK}" matched 3 visible elements`))).toBe(true)
    expect(entry?.warnings?.some((w) => w.includes('no fall-through'))).toBe(true)
  })

  test('no fall-through: an ambiguous first locator wins over a unique later CSS locator', async () => {
    // The later locator is structural (captured on the recorded item): the
    // ambiguity must end the step instead of using it (spec scenario).
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        {
          id: 'press',
          type: 'click',
          effect: 'read',
          target: { locators: [LINK, 'css=a.oct-only'] },
          expect: { textVisible: 'Page 2' },
        },
      ],
      { inputs: { ...TABLE_INPUTS } },
    )
    const page = tablePage()
    page.elements = [...(page.elements ?? []), { inside: 'row-oct', locators: ['css=a.oct-only'] }]
    const { adapter } = makeAdapter([page])
    const state = await runAll(makeState(), doc, adapter)

    // add-repair-flow (task 1.2): the ambiguity waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.failure?.message).toContain(LINK)
    expect(state.failure?.message).not.toContain('css=a.oct-only')
    expect(state.failure?.message).toContain('later locators are not tried')
  })

  test('an ambiguity is not retried even inside a retry policy (structural, not a timing miss)', async () => {
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        {
          id: 'grab',
          type: 'extract',
          set: 'row_text',
          target: { locators: [LINK] },
          expect: { elementPresent: LINK, timeoutMs: 5000 },
        },
      ],
      { inputs: { ...TABLE_INPUTS }, onFailure: { retry: 2, then: 'stop' } },
    )
    const { adapter } = makeAdapter([tablePage()])
    const state = await runAll(makeState(), doc, adapter)

    // add-repair-flow (task 1.2): the ambiguity waits for repair — and the
    // retry policy was still NOT spent (structural, not a timing miss).
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.log.filter((e) => e.stepId === 'grab')).toHaveLength(1) // the policy was NOT spent
  })
})

// ---------------------------------------------------------------------------
// Task 2.2: which targets must be unique
// ---------------------------------------------------------------------------

describe('uniqueness per step type (task 2.2)', () => {
  function extractDoc(within: boolean): WorkflowDocument {
    return makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        {
          id: 'grab',
          type: 'extract',
          set: 'row_text',
          target: {
            locators: [LINK],
            ...(within ? { within: { role: 'row', containsText: '{{month_label}}' } } : {}),
          },
          expect: { elementPresent: LINK, timeoutMs: 5000 },
        },
      ],
      { inputs: { ...TABLE_INPUTS } },
    )
  }

  test('a single-value extract without a scope is ambiguity-bound', async () => {
    const { adapter } = makeAdapter([tablePage()])
    const state = await runAll(makeState(), extractDoc(false), adapter)
    // add-repair-flow (task 1.2): the ambiguity waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
  })

  test('an assert target is ambiguity-bound', async () => {
    const doc = makeDoc([
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
      { id: 'verify', type: 'assert', target: { locators: [LINK] }, expect: { elementPresent: LINK, timeoutMs: 5000 } },
    ])
    const { adapter } = makeAdapter([tablePage()])
    const state = await runAll(makeState(), doc, adapter)
    // add-repair-flow (task 1.2): the ambiguity waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.failure?.stepId).toBe('verify')
  })

  test('a scoped list extract needs a unique container; its rows keep the expected multiplicity', async () => {
    const listPage: FakePageScript = {
      urlPrefix: LIST_URL,
      elements: [
        BASE_TEXT,
        { id: 'tbl', role: 'table', text: 'Monthly statements' },
        // Two rows inside the container: the EXPECTED multiplicity.
        { inside: 'tbl', locators: ['css=tbody tr'], text: 'October 2026' },
        { inside: 'tbl', locators: ['css=tbody tr'], text: 'November 2026' },
      ],
    }
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        {
          id: 'rows',
          type: 'extract',
          set: 'first_row',
          target: { locators: ['css=tbody tr'], within: { role: 'table', containsText: 'Monthly statements' } },
          expect: { elementPresent: 'css=tbody tr', timeoutMs: 5000 },
        },
      ],
      { inputs: { ...TABLE_INPUTS } },
    )
    const { adapter } = makeAdapter([listPage])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    expect(state.vars['first_row']).toBe('October 2026') // first row of the unique container
    const entry = state.log.find((e) => e.stepId === 'rows')
    expect(entry?.status).toBe('passed')
    expect(entry?.locatorMatched).toBe('css=tbody tr')
  })

  test('the same row locator WITHOUT a container scope stays ambiguity-bound (rows are not a licence)', async () => {
    const listPage: FakePageScript = {
      urlPrefix: LIST_URL,
      elements: [
        BASE_TEXT,
        { id: 'tbl', role: 'table', text: 'Monthly statements' },
        { inside: 'tbl', locators: ['css=tbody tr'], text: 'October 2026' },
        { inside: 'tbl', locators: ['css=tbody tr'], text: 'November 2026' },
      ],
    }
    const doc = makeDoc([
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
      { id: 'rows', type: 'extract', set: 'first_row', target: { locators: ['css=tbody tr'] }, expect: { elementPresent: 'css=tbody tr', timeoutMs: 5000 } },
    ])
    const { adapter } = makeAdapter([listPage])
    const state = await runAll(makeState(), doc, adapter)
    // add-repair-flow (task 1.2): the ambiguity waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.failure?.message).toContain('2 visible elements')
  })
})

// ---------------------------------------------------------------------------
// Task 2.3: `within` resolves exactly one container first
// ---------------------------------------------------------------------------

describe('within scope (task 2.3)', () => {
  function scopedDownloadDoc(): WorkflowDocument {
    return makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        {
          id: 'pull',
          type: 'download',
          effect: 'read',
          target: { locators: [LINK], within: { role: 'row', containsText: '{{month_label}}' } },
          saveAs: 'statement.pdf',
          expect: { elementPresent: LINK, timeoutMs: 5000 },
        },
      ],
      { inputs: { ...TABLE_INPUTS } },
    )
  }

  /** A downloads-capable adapter: the hooks check precedes target resolution. */
  function hookedTableAdapter(pages: FakePageScript[] = [tablePage()]): { adapter: FakePageAdapter; hooks: ReturnType<typeof fakeDownloadHooks> } {
    const made = makeAdapter(pages)
    const hooks = fakeDownloadHooks(DOWNLOAD_OK)
    made.adapter.downloads = hooks
    return { adapter: made.adapter, hooks }
  }

  test('the scoped target picks the RIGHT row: the link in the October 2026 row is used', async () => {
    const { adapter, hooks } = hookedTableAdapter()
    const state = await runAll(
      makeState(),
      scopedDownloadDoc(),
      adapter,
      { ...OK_INPUTS, month_label: 'October 2026' },
    )

    expect(state.status).toBe('succeeded')
    expect(hooks.armedMethods).toHaveLength(1) // the file was taken
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('passed')
    expect(entry?.locatorMatched).toBe(LINK)
    // The acting methods CLICK the target: the page moved to the OCTOBER
    // file, not the November row's link that happens to be declared first.
    expect(adapter.liveSessionUrls()).toEqual([OCT_URL])
  })

  test('several containers matching the scope are an ambiguity naming the scope', async () => {
    const doubledPage: FakePageScript = {
      urlPrefix: LIST_URL,
      elements: [
        BASE_TEXT,
        { id: 'row-oct-1', role: 'row', text: 'October 2026' },
        { id: 'row-oct-2', role: 'row', text: 'October 2026 (final reminder)' }, // contains the label too
        { inside: 'row-oct-1', locators: [LINK] },
        { inside: 'row-oct-2', locators: [LINK] },
      ],
    }
    const { adapter } = hookedTableAdapter([doubledPage])
    const state = await runAll(
      makeState(),
      scopedDownloadDoc(),
      adapter,
      { ...OK_INPUTS, month_label: 'October 2026' },
    )

    // add-repair-flow (task 1.2): the scope ambiguity waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.failure?.stepId).toBe('pull')
    expect(state.failure?.message).toContain('within scope')
    expect(state.failure?.message).toContain('role "row"')
    expect(state.failure?.message).toContain('2 visible containers')
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.warnings?.some((w) => w.includes('matched 2 containers'))).toBe(true)
  })

  test('a month that is not listed waits page-changed with a not-found report naming the scope', async () => {
    const { adapter } = hookedTableAdapter()
    const state = await runAll(
      makeState(),
      scopedDownloadDoc(),
      adapter,
      { ...OK_INPUTS, month_label: 'September 2099' },
    )

    // add-repair-flow (task 1.2): the not-found scope waits for repair.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(state.failure?.message).toContain('within scope')
    expect(state.failure?.message).toContain('September 2099')
    expect(state.failure?.message).toContain('no visible container')
  })

  test('an unresolvable placeholder in the scope fails the step before reading', async () => {
    // month_label is declared but resolves to no value for this run —
    // the executor's interpolation fails like on every other surface.
    const { adapter } = hookedTableAdapter()
    const state = await runAll(makeState(), scopedDownloadDoc(), adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe('PLACEHOLDER_UNKNOWN')
    expect(state.failure?.message).toContain('within scope')
  })
})

// ---------------------------------------------------------------------------
// Task 2.4: the workflow failure policy surfaces `pauseSchedule`
// ---------------------------------------------------------------------------

describe('onFailure.then (task 2.4)', () => {
  function failingDoc(then: 'stop' | 'pause_and_notify' | undefined, retry = 0, onFail?: WorkflowStep['onFail']): WorkflowDocument {
    const base = makeDoc(undefined, then === undefined ? {} : { onFailure: { retry, then } })
    const go = base.steps[0]
    if (go === undefined || go.type !== 'navigate') throw new Error('fixture broken')
    return { ...base, steps: [{ ...go, expect: { textVisible: 'Totally Absent Heading', timeoutMs: 5000 }, onFail }] }
  }

  test('pause_and_notify sets pauseSchedule on the failed run state', async () => {
    const { adapter } = makeAdapter([BASE_ONLY_PAGE()])
    const state = await runAll(makeState(), failingDoc('pause_and_notify'), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.pauseSchedule).toBe(true)
  })

  test('the flag applies only after the retries are exhausted (one entry per attempt, then the flag)', async () => {
    const { adapter } = makeAdapter([BASE_ONLY_PAGE()])
    const state = await runAll(makeState(), failingDoc('pause_and_notify', 1), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.log.filter((e) => e.stepId === 'go')).toHaveLength(2) // 1 + 1 retry
    expect(state.pauseSchedule).toBe(true)
  })

  test('stop leaves pauseSchedule unset', async () => {
    const { adapter } = makeAdapter([BASE_ONLY_PAGE()])
    const state = await runAll(makeState(), failingDoc('stop'), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.pauseSchedule).toBeUndefined()
  })

  test('no onFailure.then at all leaves pauseSchedule unset (the default is stop)', async () => {
    const { adapter } = makeAdapter([BASE_ONLY_PAGE()])
    const state = await runAll(makeState(), failingDoc(undefined), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.pauseSchedule).toBeUndefined()
  })

  test('the broken-page ending (onFail request_sign_in, no signal) is a step failure and sets the flag', async () => {
    const { adapter } = makeAdapter([BASE_ONLY_PAGE()]) // no sign-in signal armed
    const state = await runAll(makeState(), failingDoc('pause_and_notify', 0, 'request_sign_in'), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.pauseSchedule).toBe(true)
  })

  test('a watchdog deadline ending is NOT a step failure: the flag stays unset', async () => {
    const { adapter } = makeAdapter([PORTAL_OK_PAGE()])
    // The first step PASSES (the deadline must race a still-running run,
    // not finalize an already failed one).
    const doc = makeDoc(undefined, { onFailure: { retry: 0, then: 'pause_and_notify' } })
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(started.status).toBe('running')
    const failed = await advance(started, doc, adapter, { type: 'deadline', stepId: 'go' }, { now: () => adapter.clock.now() })
    expect(failed.status).toBe('failed-and-notified')
    expect(failed.failure?.code).toBe(FAILURE_CODES.STEP_DEADLINE)
    expect(failed.pauseSchedule).toBeUndefined()
  })

  test('a refusal before the first step is NOT a step failure: the flag stays unset', async () => {
    const { adapter } = makeAdapter([PORTAL_OK_PAGE()])
    const doc = failingDoc('pause_and_notify')
    const state = await startRun(doc, {}, makeState(), opts(adapter)) // required input missing
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.message).toContain('month_input')
    expect(state.pauseSchedule).toBeUndefined()
  })

  test('the restart-budget ending is NOT a step failure: the flag stays unset', async () => {
    const { adapter } = makeAdapter([PORTAL_OK_PAGE()])
    const doc = makeDoc(undefined, { onFailure: { retry: 0, then: 'pause_and_notify' } })
    let state = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(state.status).toBe('running')
    for (let i = 0; i < 3; i++) {
      state = await advance(state, doc, adapter, { type: 'interrupted', reason: 'chrome-restart' }, { now: () => adapter.clock.now() })
    }
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.RESTART_BUDGET_EXHAUSTED)
    expect(state.pauseSchedule).toBeUndefined()
  })
})

/** Page fixtures for the failure-policy block: a portal page without the expected heading, and one with it. */
function BASE_ONLY_PAGE(): FakePageScript {
  return { urlPrefix: LIST_URL, elements: [BASE_TEXT] }
}
function PORTAL_OK_PAGE(): FakePageScript {
  return { urlPrefix: LIST_URL, elements: [{ text: 'Statements for February 2026', tag: 'h1' }] }
}
