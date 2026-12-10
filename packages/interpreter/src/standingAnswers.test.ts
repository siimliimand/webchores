/**
 * Engine tests for add-readiness-check tasks 2.1–2.3 (design decisions 1–3),
 * driven through the fake adapter with an injected clock — the three spec
 * scenarios BY NAME plus the keep-baseline answers:
 *
 * - "Month not listed yet": the item step's row scope finds no row and
 *   `nothingFound: "succeed_empty"` — the run SUCCEEDS with the
 *   nothing-found note, saves no file and signals the host not to record
 *   the idempotency key (`nothingFound: true`).
 * - "Several matches, ask": three links match and `several: "ask"` — the
 *   run pauses as ask-human naming three matches; the continue pass acts on
 *   the element THE USER ACTIVATED (not a re-query).
 * - "Other step unaffected": a step that is not the item step finding
 *   nothing under `succeed_empty` still fails as before.
 * - `several: "stop"` and `nothingFound: "stop"` keep today's failure
 *   results (AMBIGUOUS_MATCH / LOCATOR_MISS).
 */
import { describe, expect, test } from 'vitest'
import type { CasesDeclaration, WorkflowDocument } from '@bwa/workflow-schema'
import { FAILURE_CODES, NOTHING_FOUND_NOTE, advance, startRun } from './machine'
import { fakeDownloadHooks, type FakePageScript } from './fakeAdapter'
import { expectJsonRoundTrip, LIST_URL, makeAdapter, makeDoc, makeState } from './testSupport'
import { isTerminal, isWaiting, type RunState } from './runState'
import type { DownloadOutcome } from './adapter'

const OK_INPUTS = { month_input: '2026-02' }
const BASE_TEXT = { text: 'Statements for February' }

const LINK = 'role=link[name=Download]'
const OCT_URL = `${LIST_URL}/files/statement-2026-10.pdf`
const NOV_URL = `${LIST_URL}/files/statement-2026-11.pdf`
const DEC_URL = `${LIST_URL}/files/statement-2026-12.pdf`

/** The fixture portal's table shape: a "Download" link in EVERY row. */
function tablePage(): FakePageScript {
  return {
    urlPrefix: LIST_URL,
    elements: [
      BASE_TEXT,
      { id: 'row-oct', role: 'row', text: 'October 2026' },
      { id: 'row-nov', role: 'row', text: 'November 2026' },
      { id: 'row-dec', role: 'row', text: 'December 2026' },
      // A link per row, all answering the SAME locator; each navigates to
      // its own file so the tests can tell WHICH element was acted on.
      { inside: 'row-nov', locators: [LINK], onEvent: { goto: NOV_URL } },
      { inside: 'row-oct', locators: [LINK], onEvent: { goto: OCT_URL } },
      { inside: 'row-dec', locators: [LINK], onEvent: { goto: DEC_URL } },
    ],
  }
}

const TABLE_INPUTS = {
  month_input: { type: 'month', required: true },
  month_label: { type: 'text' },
} as const

function opts(adapter: ReturnType<typeof makeAdapter>['adapter']) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

/** Drives the machine until the run settles. */
async function runAll(state: RunState, doc: WorkflowDocument, adapter: ReturnType<typeof makeAdapter>['adapter'], inputs: Record<string, string> = OK_INPUTS): Promise<RunState> {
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

/** Resumes a waiting run and drives it until it settles again. */
async function resume(state: RunState, doc: WorkflowDocument, adapter: ReturnType<typeof makeAdapter>['adapter']): Promise<RunState> {
  let current = await advance(state, doc, adapter, { type: 'resume' }, { now: () => adapter.clock.now() })
  for (let guard = 0; guard < 100; guard++) {
    if (isTerminal(current.status) || isWaiting(current.status)) return current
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

/** A download item step named by `cases.item`; `scoped` adds the month-row `within` scope. */
function itemDoc(cases: CasesDeclaration, opts?: { scoped?: boolean }): WorkflowDocument {
  return makeDoc(
    [
      { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
      {
        id: 'pull',
        type: 'download',
        effect: 'read',
        target: {
          locators: [LINK],
          ...(opts?.scoped === true ? { within: { role: 'row', containsText: '{{month_label}}' } } : {}),
        },
        saveAs: 'statement.pdf',
        expect: { elementPresent: LINK, timeoutMs: 5000 },
      },
      { id: 'deliver', type: 'output', kind: 'local_file', path: 'statements/{{month_input}}.pdf' },
    ],
    { inputs: { ...TABLE_INPUTS }, cases },
  )
}

/** A downloads-capable adapter over `pages` (the hooks check precedes target resolution). */
function hookedAdapter(pages: FakePageScript[]): { adapter: ReturnType<typeof makeAdapter>['adapter']; hooks: ReturnType<typeof fakeDownloadHooks> } {
  const made = makeAdapter(pages)
  const hooks = fakeDownloadHooks(DOWNLOAD_OK)
  made.adapter.downloads = hooks
  return { adapter: made.adapter, hooks }
}

/* ------------------------------------------------------------------ */
/* Spec scenario: Month not listed yet (task 2.2, succeed_empty)        */
/* ------------------------------------------------------------------ */

describe('succeed_empty ends the run succeeded with a nothing-found note (task 2.2)', () => {
  test('the item step\u2019s empty row scope succeeds: note, no file, no idempotency signal, remaining steps skipped', async () => {
    const doc = itemDoc({ item: 'pull', nothingFound: 'succeed_empty', several: 'ask' }, { scoped: true })
    const { adapter, hooks } = hookedAdapter([tablePage()])
    const state = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'September 2099' })

    expect(state.status).toBe('succeeded')
    expect(state.failure).toBeUndefined()
    // The host contract: this flag says DO NOT RECORD the idempotency key.
    expect(state.nothingFound).toBe(true)
    // No file: the download hooks were never armed.
    expect(hooks.armedMethods).toEqual([])
    // The item step logs `outcome: 'nothing-found'` + the pinned notice note.
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('passed')
    expect(entry?.outcome).toBe('nothing-found')
    expect(entry?.warnings?.includes(NOTHING_FOUND_NOTE)).toBe(true)
    // Remaining steps do not run (nothing to deliver).
    expect(state.log.some((e) => e.stepId === 'deliver')).toBe(false)
    expect(state.outputs).toEqual([])
    // JSON-serialisable: the host persists the state verbatim.
    expectJsonRoundTrip(state)
  })

  test('succeed_empty applies on a plain locator miss too (not only an empty scope)', async () => {
    const doc = itemDoc({ item: 'pull', nothingFound: 'succeed_empty' })
    const { adapter, hooks } = hookedAdapter([{ urlPrefix: LIST_URL, elements: [BASE_TEXT] }])
    const state = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'October 2026' })

    expect(state.status).toBe('succeeded')
    expect(state.nothingFound).toBe(true)
    expect(hooks.armedMethods).toEqual([])
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.outcome).toBe('nothing-found')
    expect(entry?.warnings?.includes(NOTHING_FOUND_NOTE)).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* Spec scenario: Several matches, ask (task 2.3)                       */
/* ------------------------------------------------------------------ */

describe('several: ask pauses and continues on the user\u2019s element (task 2.3)', () => {
  test('three matching links pause as ask-human naming three matches; continue downloads via the activated link', async () => {
    const doc = itemDoc({ item: 'pull', nothingFound: 'succeed_empty', several: 'ask' })
    const page = tablePage()
    const { adapter, hooks } = hookedAdapter([page])
    const paused = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'October 2026' })

    // The pause: ask-human, question naming the count and the matches.
    expect(paused.status).toBe('ask-human')
    expect(paused.waiting?.reason).toBe('question')
    expect(paused.waiting?.stepId).toBe('pull')
    expect(paused.waiting?.severalAsk).toBe(true)
    expect(paused.waiting?.message).toContain('3 links match')
    expect(paused.waiting?.message).toContain(JSON.stringify(LINK))
    expect(paused.waiting?.message).toContain('Pick the right one in the automation window, then press Continue')
    // Nothing armed while paused (no file until the user answers).
    expect(hooks.armedMethods).toEqual([])

    // The user activates the NOVEMBER row's link in the automation window
    // (a real click the in-page side observes), then presses Continue.
    const novLink = page.elements?.find((el) => el.inside === 'row-nov')
    if (novLink === undefined) throw new Error('fixture broken')
    novLink.userActivated = true

    const resumed = await resume(paused, doc, adapter)
    expect(resumed.status).toBe('succeeded')
    expect(resumed.nothingFound).toBeUndefined() // a real fetch records the key
    // The file was taken via the ACTIVATED element (November), not the
    // first match (October) — the continue did not re-query and guess.
    expect(hooks.armedMethods).toHaveLength(1)
    expect(adapter.liveSessionUrls()).toContain(NOV_URL)
    // The continue pass is logged as a normal pass with the continue note.
    const entries = resumed.log.filter((e) => e.stepId === 'pull')
    expect(entries).toHaveLength(2) // the skipped pause entry + the pass
    expect(entries.at(-1)?.status).toBe('passed')
    expect(entries.at(-1)?.locatorMatched).toBe(LINK)
    expect(entries.at(-1)?.warnings?.some((w) => w.includes('continuing on the element the user activated'))).toBe(true)
  })

  test('several containers with several: "ask" also continue on the activated element', async () => {
    const doubledPage: FakePageScript = {
      urlPrefix: LIST_URL,
      elements: [
        BASE_TEXT,
        { id: 'row-oct-1', role: 'row', text: 'October 2026' },
        { id: 'row-oct-2', role: 'row', text: 'October 2026 (final reminder)' }, // contains the label too
        { inside: 'row-oct-1', locators: [LINK], onEvent: { goto: OCT_URL } },
        { inside: 'row-oct-2', locators: [LINK], onEvent: { goto: NOV_URL } },
      ],
    }
    const doc = itemDoc({ item: 'pull', several: 'ask' }, { scoped: true })
    const page = doubledPage
    const { adapter, hooks } = hookedAdapter([page])
    const paused = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'October 2026' })

    expect(paused.status).toBe('ask-human')
    expect(paused.waiting?.severalAsk).toBe(true)
    expect(paused.waiting?.message).toContain('2 rows match')
    expect(paused.waiting?.message).toContain('October 2026')

    // The user activates the link in the SECOND row.
    const reminderLink = page.elements?.find((el) => el.inside === 'row-oct-2')
    if (reminderLink === undefined) throw new Error('fixture broken')
    reminderLink.userActivated = true

    const resumed = await resume(paused, doc, adapter)
    expect(resumed.status).toBe('succeeded')
    expect(hooks.armedMethods).toHaveLength(1)
    expect(adapter.liveSessionUrls()).toContain(NOV_URL)
  })
})

/* ------------------------------------------------------------------ */
/* Spec scenario: Other step unaffected                                 */
/* ------------------------------------------------------------------ */

describe('other steps keep their failure behaviour (spec scenario)', () => {
  test('a non-item step finding nothing waits page-changed under succeed_empty (no success path)', async () => {
    const doc = makeDoc(
      [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Statements', timeoutMs: 5000 } },
        // NOT the item step: it misses on the fixture page.
        { id: 'peek', type: 'extract', set: 'peeked', target: { locators: ['css=.missing'] }, expect: { elementPresent: 'css=.missing', timeoutMs: 5000 } },
        { id: 'pull', type: 'download', effect: 'read', target: { locators: [LINK] }, saveAs: 'statement.pdf', expect: { elementPresent: LINK, timeoutMs: 5000 } },
      ],
      { inputs: { ...TABLE_INPUTS }, cases: { item: 'pull', nothingFound: 'succeed_empty', several: 'ask' } },
    )
    const { adapter, hooks } = hookedAdapter([tablePage()])
    const state = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'October 2026' })

    // add-repair-flow (task 1.2): the standing answer did NOT apply to a
    // non-item step — the miss waits for repair instead (never succeed_empty).
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(state.failure?.stepId).toBe('peek')
    // The success-with-note path never applied.
    expect(state.nothingFound).toBeUndefined()
    const entry = state.log.find((e) => e.stepId === 'peek')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
    // The run never reached the item step: nothing armed, nothing delivered.
    expect(hooks.armedMethods).toEqual([])
  })
})

/* ------------------------------------------------------------------ */
/* The "stop" answers keep today's failure results (tasks 2.1 baseline) */
/* ------------------------------------------------------------------ */

describe('stop (and undeclared answers) keep the baseline failures', () => {
  test('several: "stop" keeps the AMBIGUOUS_MATCH baseline — which now waits page-changed', async () => {
    const doc = itemDoc({ item: 'pull', nothingFound: 'succeed_empty', several: 'stop' })
    const { adapter } = hookedAdapter([tablePage()])
    const state = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'October 2026' })

    // add-repair-flow (task 1.2): `several: "stop"` does not REPLACE the
    // ambiguity (no ask interception) — but the baseline failure itself is
    // now the page-changed wait, not failed-and-notified.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.failure?.stepId).toBe('pull')
    expect(state.failure?.message).toContain('3 visible elements')
    expect(state.nothingFound).toBeUndefined()
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
  })

  test('nothingFound: "stop" keeps the baseline LOCATOR_MISS — which now waits page-changed', async () => {
    const doc = itemDoc({ item: 'pull', nothingFound: 'stop', several: 'stop' }, { scoped: true })
    const { adapter } = hookedAdapter([tablePage()])
    const state = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'September 2099' })

    // add-repair-flow (task 1.2): `nothingFound: "stop"` does not REPLACE
    // the miss — the baseline failure is now the page-changed wait.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.LOCATOR_MISS)
    expect(state.failure?.pageChanged).toBe('not-found')
    expect(state.failure?.stepId).toBe('pull')
    expect(state.failure?.message).toContain('within scope')
    expect(state.failure?.message).toContain('September 2099')
    expect(state.nothingFound).toBeUndefined()
    const entry = state.log.find((e) => e.stepId === 'pull')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
  })
})

/* ------------------------------------------------------------------ */
/* nothingFound: "ask" — pause until the item appears                   */
/* ------------------------------------------------------------------ */

describe('nothingFound: ask pauses until the item appears (task 2.1)', () => {
  test('the run pauses with a question and succeeds once the page shows the item', async () => {
    const doc = itemDoc({ item: 'pull', nothingFound: 'ask' })
    const page: FakePageScript = { urlPrefix: LIST_URL, elements: [BASE_TEXT] }
    const { adapter, hooks } = hookedAdapter([page])
    const paused = await runAll(makeState(), doc, adapter, { ...OK_INPUTS, month_label: 'October 2026' })

    expect(paused.status).toBe('ask-human')
    expect(paused.waiting?.reason).toBe('question')
    expect(paused.waiting?.stepId).toBe('pull')
    // A not-found ask is NOT a several-ask: the resume is a plain re-run.
    expect(paused.waiting?.severalAsk).toBeUndefined()
    expect(paused.waiting?.message).toContain('Nothing on the page matches')
    expect(paused.waiting?.message).toContain(JSON.stringify(LINK))

    // Still nothing: the resume re-raises the same question.
    const again = await resume(paused, doc, adapter)
    expect(again.status).toBe('ask-human')
    expect(again.waiting?.message).toContain('Nothing on the page matches')

    // The item appears; the next resume fetches it normally.
    page.elements = [...(page.elements ?? []), { locators: [LINK] }]
    const done = await resume(again, doc, adapter)
    expect(done.status).toBe('succeeded')
    expect(done.nothingFound).toBeUndefined()
    expect(hooks.armedMethods).toHaveLength(1)
  })
})
