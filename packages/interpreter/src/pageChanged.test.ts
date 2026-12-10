/**
 * add-repair-flow tasks 1.1 + 1.2 — page-changed failures wait for repair.
 *
 * Task 1.1: a successful step's log entry records the matched element's
 * computed role and accessible name (semantic identity only — the repair
 * self-apply compares them).
 *
 * Task 1.2: the three repairable failure kinds (`not-found`, `ambiguous`,
 * `list-missing`) end in an `ask-human` wait with reason `page-changed`
 * instead of `failed-and-notified`; every other failure (expect mismatch,
 * the sign-in probe's broken-page report) is unchanged; retries and the
 * item step's standing answers keep their places in the pipeline.
 */

import { describe, expect, test } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { LIST_URL, makeAdapter, makeDoc, makeState, makeWatchDoc } from './testSupport'
import { isTerminal, type RunState } from './runState'
import { fakeDownloadHooks, FakeClock, FakePageAdapter, type FakePageScript } from './fakeAdapter'
import type { DownloadOutcome } from './adapter'

const PORTAL_PAGE: FakePageScript = {
  urlPrefix: LIST_URL,
  elements: [{ text: 'Statements for February 2026', tag: 'h1' }],
}

const OK_INPUTS = { month_input: '2026-02' }

function opts(adapter: FakePageAdapter) {
  return {
    adapter,
    now: () => adapter.clock.now(),
    succeededKeys: new Set<string>() as ReadonlySet<string>,
  }
}

/** Drives the machine until the run settles (terminal or waiting). */
async function runAll(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  let current = state
  if (current.status === 'queued') {
    current = await startRun(doc, OK_INPUTS, current, opts(adapter))
  }
  for (let guard = 0; guard < 100; guard++) {
    if (isTerminal(current.status) || current.status === 'ask-human' || current.status === 'sign-in-requested')
      return current
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
  }
  return current
}

const DOWNLOAD_OK: DownloadOutcome = {
  ok: true,
  method: 'blob-catch',
  bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
  metadata: { mimeType: 'application/pdf', bytes: 4 },
}

/* ------------------------------------------------------------------ */
/* Task 1.1: matched role + name in the step log                       */
/* ------------------------------------------------------------------ */

describe('matched role and name in the step log (add-repair-flow task 1.1)', () => {
  test("a successful click logs the matched element's role and accessible name", async () => {
    // The element declares role+name explicitly; the locator matches it.
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Next page"]'] },
        expect: { textVisible: 'Page 2' },
      },
    ])
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          PORTAL_PAGE.elements?.[0] ?? { text: 'Statements' },
          {
            role: 'button',
            name: 'Next page',
            locators: ['role=button[name="Next page"]'],
            onEvent: { reveal: 'Page 2' },
          },
        ],
      },
    ])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'press')
    expect(entry?.status).toBe('passed')
    expect(entry?.locatorMatched).toBe('role=button[name="Next page"]')
    // Semantic identity only — never page content; compared by self-apply.
    expect(entry?.matchedRole).toBe('button')
    expect(entry?.matchedName).toBe('Next page')
  })

  test('an element without scripted role/name derives BOTH from its role=…[name="…"] locator', async () => {
    // Existing fixture pages that declare role+name locators (and only
    // `matchLocatorIndex`) must produce role/name entries without edits.
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'grab',
        type: 'extract',
        set: 'label',
        target: { locators: ['role=button[name="Search"]'] },
        expect: { elementPresent: 'role=button[name="Search"]', timeoutMs: 5000 },
      },
    ])
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          PORTAL_PAGE.elements?.[0] ?? { text: 'Statements' },
          {
            matchLocatorIndex: 0,
            locators: ['role=button[name="Search"]'],
            text: 'Search the archive',
          },
        ],
      },
    ])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'grab')
    expect(entry?.status).toBe('passed')
    expect(entry?.matchedRole).toBe('button')
    expect(entry?.matchedName).toBe('Search')
  })

  test('a non-role locator logs no role/name (the pair is set together)', async () => {
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'grab',
        type: 'extract',
        set: 'label',
        target: { locators: ['css=.heading'] },
        expect: { elementPresent: 'css=.heading', timeoutMs: 5000 },
      },
    ])
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [{ locators: ['css=.heading'], text: 'Statements', tag: 'h2' }],
      },
    ])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'grab')
    expect(entry?.locatorMatched).toBe('css=.heading')
    expect(entry?.matchedRole).toBeUndefined()
    expect(entry?.matchedName).toBeUndefined()
  })

  test('regression-2: a matched ROW logs its role but NEVER its accessible name (the name is the whole row text)', async () => {
    // The watch flow's shape: the matched element is a table ROW whose
    // accessible name is its ENTIRE text ("Notice #1Scheduled maintenance")
    // — page content the step log must never carry. The role alone rides.
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'grab',
        type: 'extract',
        set: 'row',
        target: { locators: ['css=tbody tr'] },
        expect: { elementPresent: 'css=tbody tr', timeoutMs: 5000 },
      },
    ])
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          PORTAL_PAGE.elements?.[0] ?? { text: 'Statements' },
          {
            role: 'row',
            name: 'Notice #1Scheduled maintenance',
            locators: ['css=tbody tr'],
            text: 'Notice #1Scheduled maintenance',
          },
        ],
      },
    ])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const entry = state.log.find((e) => e.stepId === 'grab')
    expect(entry?.status).toBe('passed')
    // The role is not page content — it rides.
    expect(entry?.matchedRole).toBe('row')
    // The name would be the whole row text — it must NOT.
    expect(entry?.matchedName).toBeUndefined()
  })

  test('regression-2: a control (button) still logs BOTH role and name; a >120-char name is capped', async () => {
    const longName = 'Save the whole archive'.padEnd(140, 'x')
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Next page"]'] },
        expect: { textVisible: 'Page 2' },
      },
      {
        id: 'grab',
        type: 'extract',
        set: 'label',
        target: { locators: ['css=.long-named-control'] },
        expect: { elementPresent: 'css=.long-named-control', timeoutMs: 5000 },
      },
    ])
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          PORTAL_PAGE.elements?.[0] ?? { text: 'Statements' },
          {
            role: 'button',
            name: 'Next page',
            locators: ['role=button[name="Next page"]'],
            onEvent: { reveal: 'Page 2' },
          },
          {
            role: 'button',
            name: longName,
            locators: ['css=.long-named-control'],
            text: longName,
          },
        ],
      },
    ])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const pressed = state.log.find((e) => e.stepId === 'press')
    expect(pressed?.matchedRole).toBe('button')
    expect(pressed?.matchedName).toBe('Next page')
    // The belt: even a control's name is capped — a runaway aria-label must
    // not ride the wire.
    const grabbed = state.log.find((e) => e.stepId === 'grab')
    expect(grabbed?.matchedRole).toBe('button')
    expect(grabbed?.matchedName).toBe(longName.slice(0, 120))
  })
})

/* ------------------------------------------------------------------ */
/* Task 1.2: the three repairable kinds wait page-changed              */
/* ------------------------------------------------------------------ */

describe('page-changed failures wait for repair (add-repair-flow task 1.2)', () => {
  test('not-found: every locator misses → ask-human page-changed, NOT failed-and-notified', async () => {
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Next"]', 'css=a.next'] },
        expect: { textVisible: 'Page 2' },
      },
    ])
    // The page drifted: neither locator answers any more.
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Statements for February 2026' }] }])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.waiting?.stepId).toBe('press')
    expect(state.waiting?.message).toContain('matched none of its 2 locators')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(state.failure?.stepId).toBe('press')
    // The step log names the waiting reason; the step itself still failed.
    const entry = state.log.find((e) => e.stepId === 'press')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
    expect(state.pauseSchedule).toBeUndefined() // not a Watch list: no forced pause
  })

  test('ambiguous: a uniqueness-bound click with 3 answers waits page-changed; a download arms nothing', async () => {
    const hooks = fakeDownloadHooks(DOWNLOAD_OK)
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'pull',
        type: 'download',
        effect: 'read',
        target: { locators: ['css=a.download-link'] },
        saveAs: 'statement.pdf',
        expect: { elementPresent: 'css=a.download-link', timeoutMs: 5000 },
      },
    ])
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          { text: 'Statements for February 2026' },
          { locators: ['css=a.download-link'], text: 'Download' },
          { locators: ['css=a.download-link'], text: 'Download' },
          { locators: ['css=a.download-link'], text: 'Download' },
        ],
      },
    ])
    adapter.downloads = hooks
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.waiting?.message).toContain('3 visible elements')
    // Nothing was downloaded: the ambiguity ends the step before any arm.
    expect(hooks.armedMethods).toEqual([])
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
  })

  test('list-missing: a Watch compare whose container is gone waits page-changed and pauses the schedule', async () => {
    const doc = makeWatchDoc(undefined, { onFailure: { retry: 2, then: 'stop' } })
    // The board TEXT is visible, the role=list CONTAINER is gone.
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Notices board' }] }])
    const state = await runAll(makeState({ workflowId: 'wf-watch' }), doc, adapter)

    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.failure?.pageChanged).toBe('list-missing')
    // Decision 5's forced pause carries to the WAIT path — even though the
    // policy says `stop`.
    expect(state.pauseSchedule).toBe(true)
    // No retry despite onFailure.retry: 2 (a broken list is not retried).
    expect(state.log.filter((e) => e.stepId === 'rows')).toHaveLength(1)
    const entry = state.log.find((e) => e.stepId === 'rows')
    expect(entry?.outcome).toBe('page-changed')
    expect(state.watchCommit).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Unchanged failures                                                  */
/* ------------------------------------------------------------------ */

describe('failures that are NOT the page changing stay failed-and-notified', () => {
  test('an expect mismatch (target found, text never appears) is an ordinary failure', async () => {
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Totally Absent Heading', timeoutMs: 5000 },
      },
    ])
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.EXPECT_MISMATCH)
    expect(state.failure?.pageChanged).toBeUndefined()
    expect(state.waiting).toBeUndefined()
    expect(state.log[0]?.outcome).toBeUndefined()
  })

  test('a sign-in probe miss (onFail request_sign_in, no signal) is a plain broken-page report', async () => {
    const base = makeDoc()
    const go = base.steps[0]
    if (go === undefined || go.type !== 'navigate') throw new Error('fixture broken')
    const doc: WorkflowDocument = {
      ...base,
      steps: [
        {
          ...go,
          expect: { textVisible: 'Totally Absent Heading', timeoutMs: 5000 },
          onFail: 'request_sign_in' as const,
        },
      ],
    }
    const { adapter } = makeAdapter([PORTAL_PAGE]) // no sign-in signal armed
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    // The unclassified broken-page report: no repair offer.
    expect(state.failure?.pageChanged).toBeUndefined()
    expect(state.waiting).toBeUndefined()
    expect(state.log[0]?.outcome).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Pipeline ordering: retries first, standing answers still intercept  */
/* ------------------------------------------------------------------ */

describe('pipeline ordering around the page-changed wait', () => {
  test('a retryable read-only step retries first, then waits page-changed', async () => {
    const doc = makeDoc(
      [
        {
          id: 'go',
          type: 'navigate',
          url: LIST_URL,
          expect: { textVisible: 'Statements', timeoutMs: 5000 },
        },
        {
          id: 'peek',
          type: 'extract',
          set: 'peeked',
          target: { locators: ['css=.gone'] },
          expect: { elementPresent: 'css=.gone', timeoutMs: 5000 },
        },
      ],
      { onFailure: { retry: 1, then: 'stop' } },
    )
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.pageChanged).toBe('not-found')
    // One entry per attempt (1 + 1 retry), THEN the wait.
    expect(state.log.filter((e) => e.stepId === 'peek')).toHaveLength(2)
    expect(state.log.filter((e) => e.stepId === 'peek').every((e) => e.status === 'failed')).toBe(true)
  })

  test('the page-changed wait takes precedence over onFail and the failure policy', async () => {
    const doc = makeDoc(
      [
        {
          id: 'go',
          type: 'navigate',
          url: LIST_URL,
          expect: { textVisible: 'Statements', timeoutMs: 5000 },
        },
        {
          id: 'press',
          type: 'click',
          effect: 'read',
          target: { locators: ['css=.gone'] },
          expect: { textVisible: 'Page 2' },
          onFail: 'stop' as const,
        },
      ],
      { onFailure: { retry: 0, then: 'pause_and_notify' } },
    )
    const { adapter } = makeAdapter([PORTAL_PAGE])
    const state = await runAll(makeState(), doc, adapter)

    // The repair offer REPLACES the failure ending and its policies: the
    // run waits page-changed instead of failing — and `onFailure.then:
    // "pause_and_notify"` does NOT set the flag here (only the list-missing
    // rule forces a pause on a wait).
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(state.pauseSchedule).toBeUndefined()
  })

  test('standing answers still intercept: several: "ask" answers the ambiguity with a question', async () => {
    const hooks = fakeDownloadHooks(DOWNLOAD_OK)
    const doc = makeDoc(
      [
        {
          id: 'go',
          type: 'navigate',
          url: LIST_URL,
          expect: { textVisible: 'Statements', timeoutMs: 5000 },
        },
        {
          id: 'pull',
          type: 'download',
          effect: 'read',
          target: { locators: ['css=a.download-link'] },
          saveAs: 'statement.pdf',
          expect: { elementPresent: 'css=a.download-link', timeoutMs: 5000 },
        },
      ],
      { inputs: {}, cases: { item: 'pull', nothingFound: 'succeed_empty', several: 'ask' } },
    )
    const { adapter } = makeAdapter([
      {
        urlPrefix: LIST_URL,
        elements: [
          { text: 'Statements for February 2026' },
          { locators: ['css=a.download-link'], text: 'Download' },
          { locators: ['css=a.download-link'], text: 'Download' },
          { locators: ['css=a.download-link'], text: 'Download' },
        ],
      },
    ])
    adapter.downloads = hooks
    const state = await runAll(makeState(), doc, adapter)

    // The standing answer intercepted BEFORE the page-changed wait.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('question')
    expect(state.waiting?.severalAsk).toBe(true)
    expect(state.failure).toBeUndefined()
    expect(state.log.find((e) => e.stepId === 'pull')?.outcome).toBeUndefined()
    expect(hooks.armedMethods).toEqual([]) // the ask pauses before any arm
  })

  test('nothingFound: "succeed_empty" still succeeds empty (no page-changed wait)', async () => {
    const hooks = fakeDownloadHooks(DOWNLOAD_OK)
    const doc = makeDoc(
      [
        {
          id: 'go',
          type: 'navigate',
          url: LIST_URL,
          expect: { textVisible: 'Statements', timeoutMs: 5000 },
        },
        {
          id: 'pull',
          type: 'download',
          effect: 'read',
          target: { locators: ['css=a.download-link'] },
          saveAs: 'statement.pdf',
          expect: { elementPresent: 'css=a.download-link', timeoutMs: 5000 },
        },
      ],
      { inputs: {}, cases: { item: 'pull', nothingFound: 'succeed_empty', several: 'ask' } },
    )
    const { adapter } = makeAdapter([PORTAL_PAGE]) // nothing answers
    adapter.downloads = hooks
    const state = await runAll(makeState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    expect(state.nothingFound).toBe(true)
    expect(state.waiting).toBeUndefined()
    expect(state.log.find((e) => e.stepId === 'pull')?.outcome).toBe('nothing-found')
  })
})

/* ------------------------------------------------------------------ */
/* The clock seam (FakeClock) is untouched by the waiting semantics    */
/* ------------------------------------------------------------------ */

describe('waiting states stay JSON-round-trippable', () => {
  test('a page-changed wait persists like any other state', async () => {
    const doc = makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['css=.gone'] },
        expect: { textVisible: 'Page 2' },
      },
    ])
    const clock = new FakeClock('2026-03-01T06:00:01.000Z')
    const adapter = new FakePageAdapter({
      clock,
      pages: [{ urlPrefix: LIST_URL, elements: [{ text: 'Statements' }] }],
    })
    const started = await startRun(doc, OK_INPUTS, makeState(), opts(adapter))
    expect(started.status).toBe('running')
    const waited = await advance(started, doc, adapter, { type: 'step-completed' }, { now: () => clock.now() })
    expect(waited.status).toBe('ask-human')
    const restored = JSON.parse(JSON.stringify(waited)) as RunState
    expect(restored).toEqual(waited)
  })
})

/* ------------------------------------------------------------------ */
/* Regression-1 fix: diagnostic runs never enter the repair wait       */
/* ------------------------------------------------------------------ */

/**
 * Regression-1 fix: DIAGNOSTIC runs (the extension's replays, case-replay
 * gate replays, self-tests and trials) deliberately run a BROKEN version to
 * produce a failing verdict — a page-changed-classified failure there must
 * take the OLD path (failed-and-notified; a broken page pauses the schedule)
 * instead of the `ask-human`/`page-changed` WAIT that task 1.2 introduced,
 * which would pend the verdict forever.
 */
describe('diagnostic runs never wait for repair (regression-1 fix)', () => {
  /** `runAll` with `diagnostic: true` threaded through BOTH entry points. */
  async function runAllDiagnostic(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
    let current = state
    if (current.status === 'queued') {
      current = await startRun(doc, OK_INPUTS, current, { ...opts(adapter), diagnostic: true })
    }
    for (let guard = 0; guard < 100; guard++) {
      if (isTerminal(current.status) || current.status === 'ask-human' || current.status === 'sign-in-requested')
        return current
      current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now(), diagnostic: true })
    }
    return current
  }

  /** A step whose locator matches nothing on the served page. */
  function missStepDoc(): WorkflowDocument {
    return makeDoc([
      {
        id: 'go',
        type: 'navigate',
        url: LIST_URL,
        expect: { textVisible: 'Statements', timeoutMs: 5000 },
      },
      {
        id: 'press',
        type: 'click',
        effect: 'read',
        target: { locators: ['role=button[name="Next"]', 'css=a.next'] },
        expect: { textVisible: 'Page 2' },
      },
    ])
  }

  test('a diagnostic locator miss ends failed-and-notified; the same run without the flag still waits', async () => {
    // The page drifted: neither locator answers any more.
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Statements for February 2026' }] }])
    const doc = missStepDoc()

    const ordinary = await runAll(makeState(), doc, makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Statements for February 2026' }] }]).adapter)
    expect(ordinary.status).toBe('ask-human')
    expect(ordinary.waiting?.reason).toBe('page-changed')

    const diagnostic = await runAllDiagnostic(makeState(), doc, adapter)
    // The OLD ending: failed-and-notified per onFailure — no wait, no repair
    // offer, and NO `failure.pageChanged` marker on the failure.
    expect(diagnostic.status).toBe('failed-and-notified')
    expect(diagnostic.waiting).toBeUndefined()
    expect(diagnostic.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(diagnostic.failure?.stepId).toBe('press')
    expect(diagnostic.failure?.pageChanged).toBeUndefined()
    // The step-log classification field may stay (the outcome WAS a
    // page-changed miss) — what must not happen is the WAIT.
    expect(diagnostic.log.find((e) => e.stepId === 'press')?.outcome).toBe('page-changed')
    expect(diagnostic.pauseSchedule).toBeUndefined()
  })

  test('a diagnostic broken page (watch list gone) fails with the schedule paused, like the pre-task-1.2 path', async () => {
    const doc = makeWatchDoc(undefined, { onFailure: { retry: 2, then: 'stop' } })
    // The board TEXT is visible, the role=list CONTAINER is gone.
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Notices board' }] }])
    const state = await runAllDiagnostic(makeState({ workflowId: 'wf-watch' }), doc, adapter)

    expect(state.status).toBe('failed-and-notified')
    expect(state.waiting).toBeUndefined()
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.failure?.pageChanged).toBeUndefined()
    // Decision 5's forced pause survives on the OLD fail path.
    expect(state.pauseSchedule).toBe(true)
  })

  test('a diagnostic run RE-ENTERED through advance (worker-restart resume) still fails instead of waiting', async () => {
    const doc = missStepDoc()
    const { adapter } = makeAdapter([{ urlPrefix: LIST_URL, elements: [{ text: 'Statements for February 2026' }] }])
    const started = await startRun(doc, OK_INPUTS, makeState(), { ...opts(adapter), diagnostic: true })
    expect(started.status).toBe('running')

    // The host's recovery path: the tab survived, the machine re-executes
    // the CURRENT step from the saved state — the diagnostic flag must ride
    // `advance`'s options for the failure pipeline to see it.
    const state = await advance(started, doc, adapter, { type: 'interrupted', reason: 'worker-restart' }, {
      now: () => adapter.clock.now(),
      diagnostic: true,
    })

    expect(state.status).toBe('failed-and-notified')
    expect(state.waiting).toBeUndefined()
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBeUndefined()
  })
})
