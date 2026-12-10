/**
 * The compare step's engine tests (add-watch-workflows tasks 2.2 and 2.3),
 * driven through the fake adapter with an injected clock:
 *
 * - task 2.2 — normalise (whitespace collapsed, case kept), hash
 *   (SHA-256 hex), classify added/removed (`new_and_removed` only for
 *   removals), write the changes variable under the step's id, baseline
 *   when the store is empty or the fingerprint differs, and the
 *   compute-don't-write rule (design decision 2: the run state's
 *   `watchCommit` is the payload the host commits on success).
 * - task 2.3 — the broken-page branches: container missing, empty list
 *   without `allowEmpty` (each WAITS `ask-human` with reason `page-changed`
 *   since add-repair-flow task 1.2 — BROKEN_PAGE classified
 *   `list-missing`, `pauseSchedule: true` whatever the failure policy
 *   says), an empty list WITH `allowEmpty` succeeding, and the runtime
 *   key-field check.
 */
import { describe, expect, test } from 'vitest'
import { compareFingerprint, type WorkflowDocument, type WorkflowStep } from '@bwa/workflow-schema'
import { FAILURE_CODES, advance, startRun } from './machine'
import { FakePageAdapter, FakeSeenItems, type FakePageScript } from './fakeAdapter'
import type { CompareItem, RunState, WatchCompareResult } from './runState'
import { LIST_URL, expectJsonRoundTrip, makeAdapter, makeDoc, makeState, makeWatchDoc } from './testSupport'

const SITE_PREFIX = LIST_URL

/** A LIST source: notices in one unique container; items are whole texts. */
function noticesPage(items: string[]): FakePageScript {
  return {
    urlPrefix: SITE_PREFIX,
    elements: [
      { text: 'Notices board' },
      { id: 'board', role: 'list', text: 'Notices board' },
      ...items.map((text) => ({ inside: 'board', locators: ['css=ul.notices li'], text })),
    ],
  }
}

/** A TABLE source: rows of named fields (the column headers of the page). */
function ordersPage(rows: Array<Record<string, string>>): FakePageScript {
  return {
    urlPrefix: SITE_PREFIX,
    elements: [
      { id: 'tbl', role: 'table', text: 'Orders' },
      ...rows.map((fields) => ({
        inside: 'tbl',
        locators: ['css=tbody tr'],
        text: Object.values(fields).join(' '),
        fields,
      })),
    ],
  }
}

function opts(adapter: FakePageAdapter) {
  return { adapter, now: () => adapter.clock.now(), succeededKeys: new Set<string>() as ReadonlySet<string> }
}

/** The workflow id the watch fixtures use (store keys are per workflow). */
const WATCH_WF = 'wf-watch'

function watchState(overrides: Partial<RunState> = {}): RunState {
  return makeState({ workflowId: WATCH_WF, resolvedInputs: {}, ...overrides })
}

/** Drives the machine until the run settles. */
async function runAll(state: RunState, doc: WorkflowDocument, adapter: FakePageAdapter): Promise<RunState> {
  let current = state
  if (current.status === 'queued') {
    current = await startRun(doc, {}, current, opts(adapter))
  }
  for (let guard = 0; guard < 50; guard++) {
    const status = current.status
    if (status === 'succeeded' || status === 'failed-and-notified' || status === 'ask-human' || status === 'sign-in-requested' || status === 'stopped-by-user') {
      return current
    }
    current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
  }
  return current
}

/** The fingerprint the store must hold for a check to be a normal (non-baseline) compare. */
function fingerprintOf(doc: WorkflowDocument): string {
  const fp = compareFingerprint(doc)
  if (fp === null) throw new Error('fixture broken: a watch doc always has a fingerprint')
  return fp
}

/** A TABLE-mode watch doc: navigate → scoped extract → compare (key on the order number unless overridden). */
function tableDoc(compareOverrides: Partial<Extract<WorkflowStep, { type: 'compare' }>> = {}, extractOverrides: Partial<Extract<WorkflowStep, { type: 'extract' }>> = {}): WorkflowDocument {
  const key = compareOverrides.key ?? ['orderNumber']
  return makeWatchDoc(
    {},
    {
      steps: [
        { id: 'go', type: 'navigate', url: LIST_URL, expect: { textVisible: 'Orders', timeoutMs: 5000 } },
        {
          id: 'rows',
          type: 'extract',
          set: 'rows_var',
          target: { locators: ['css=tbody tr'], within: { role: 'table', containsText: 'Orders' } },
          expect: { elementPresent: 'css=tbody tr', timeoutMs: 5000 },
          ...extractOverrides,
        },
        { id: 'check_updates', type: 'compare', source: 'rows_var', key, ...compareOverrides },
      ],
    },
  )
}

/** The changes variable the compare step wrote, parsed. */
function changesOf(state: RunState, stepId = 'check_updates'): { baseline: boolean; added: CompareItem[]; removed: CompareItem[] } {
  const raw = state.vars[stepId]
  if (raw === undefined) throw new Error(`no changes variable under "${stepId}"`)
  return JSON.parse(raw) as { baseline: boolean; added: CompareItem[]; removed: CompareItem[] }
}

/** A store holding the baseline the HOST would have committed from `result`. */
function committedFrom(store: FakeSeenItems, result: WatchCompareResult): void {
  store.seed(WATCH_WF, { fingerprint: result.fingerprint, items: result.savedCopy, seen: result.keys })
}

// ---------------------------------------------------------------------------
// Task 2.2: baseline (design decision 4)
// ---------------------------------------------------------------------------

describe('baseline (design decision 4)', () => {
  test('the first check (empty store) is a baseline: nothing reported, all keys saved', async () => {
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday', 'New park opening'])])
    adapter.seenItems = store
    const doc = makeWatchDoc()
    const state = await runAll(watchState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    const commit = state.watchCommit
    expect(commit).toBeDefined()
    if (commit === undefined) return
    expect(commit.baseline).toBe(true)
    expect(commit.fingerprint).toBe(fingerprintOf(doc))
    expect(commit.added).toEqual([])
    expect(commit.removed).toEqual([])
    expect(commit.savedCopy.map((item) => item.text)).toEqual(['Water outage on Monday', 'New park opening'])
    // The keys are SHA-256 hex (64 characters) — one per item.
    expect(commit.keys).toHaveLength(2)
    for (const key of commit.keys) expect(key).toMatch(/^[0-9a-f]{64}$/)

    // The changes variable carries the same classification, JSON under the
    // step's id (like an extract without `set`).
    expect(changesOf(state)).toEqual({ baseline: true, added: [], removed: [] })
    // The step log names the baseline (log-safe: a count, not page content).
    const entry = state.log.find((e) => e.stepId === 'check_updates')
    expect(entry?.status).toBe('passed')
    expect(entry?.warnings?.some((w) => w.includes('baseline'))).toBe(true)
  })

  test('a changed fingerprint starts a new baseline (the compared thing changed)', async () => {
    const store = new FakeSeenItems()
    const oldDoc = makeWatchDoc({ id: 'check_updates', source: 'rows_var' })
    const newDoc = makeWatchDoc({ id: 'check_updates', source: 'rows_var', report: 'new_and_removed' })
    store.seed(WATCH_WF, {
      fingerprint: fingerprintOf(oldDoc), // the approved version changed `report`
      items: [{ text: 'Water outage on Monday' }],
      seen: [fingerprintOf(oldDoc)], // any key; the fingerprint mismatch decides
    })
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday'])])
    adapter.seenItems = store
    const state = await runAll(watchState(), newDoc, adapter)

    expect(state.status).toBe('succeeded')
    expect(state.watchCommit?.baseline).toBe(true)
    expect(state.watchCommit?.added).toEqual([])
    expect(changesOf(state)).toEqual({ baseline: true, added: [], removed: [] })
  })

  test('a matching fingerprint is NOT a baseline: items classify against the store', async () => {
    const store = new FakeSeenItems()
    const doc = makeWatchDoc()
    // Simulate the host's commit of the first (baseline) check.
    store.seed(WATCH_WF, {
      fingerprint: fingerprintOf(doc),
      items: [{ text: 'Water outage on Monday' }],
      seen: [], // the baseline commit's keys would be here; empty keeps the item new — see next test
    })
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday', 'New park opening'])])
    adapter.seenItems = store
    const state = await runAll(watchState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    expect(state.watchCommit?.baseline).toBe(false)
    expect(changesOf(state)).toEqual({
      baseline: false,
      added: [{ text: 'Water outage on Monday' }, { text: 'New park opening' }],
      removed: [],
    })
  })

  test('a committed key is reported once — the next check after the host commit reports nothing', async () => {
    const store = new FakeSeenItems()
    const doc = makeWatchDoc()
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday'])])
    adapter.seenItems = store

    const first = await runAll(watchState(), doc, adapter)
    expect(first.watchCommit?.baseline).toBe(true)
    committedFrom(store, first.watchCommit as WatchCompareResult)

    const second = await runAll(watchState(), doc, adapter)
    expect(second.status).toBe('succeeded')
    expect(second.watchCommit?.baseline).toBe(false)
    expect(changesOf(second)).toEqual({ baseline: false, added: [], removed: [] })
    expect(second.watchCommit?.added).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// Task 2.2: classification — added once, removed only when asked for
// ---------------------------------------------------------------------------

describe('classification (design decision 1)', () => {
  test('removed items classify only with report: new_and_removed', async () => {
    const page = noticesPage(['Water outage on Monday']) // 'New park opening' is gone

    const defaultDoc = makeWatchDoc()
    const storeDefault = new FakeSeenItems()
    const { adapter: defaultAdapter } = makeAdapter([page])
    defaultAdapter.seenItems = storeDefault
    const baselineDefault = await runAll(watchState(), defaultDoc, defaultAdapter)
    committedFrom(storeDefault, baselineDefault.watchCommit as WatchCompareResult)
    const defaulted = await runAll(watchState(), defaultDoc, defaultAdapter)
    expect(defaulted.status).toBe('succeeded')
    expect(changesOf(defaulted)).toEqual({ baseline: false, added: [], removed: [] })

    // The removal-reporting version has a DIFFERENT fingerprint, so its
    // first check baselines; the seeded copy must be committed under THAT
    // fingerprint for the removal to classify.
    const removalDoc = makeWatchDoc({ report: 'new_and_removed' })
    const storeRemoval = new FakeSeenItems()
    const { adapter: removalAdapter } = makeAdapter([noticesPage(['Water outage on Monday', 'New park opening'])])
    removalAdapter.seenItems = storeRemoval
    const baselineRemoval = await runAll(watchState(), removalDoc, removalAdapter)
    committedFrom(storeRemoval, baselineRemoval.watchCommit as WatchCompareResult)

    const { adapter: goneAdapter } = makeAdapter([page])
    goneAdapter.seenItems = storeRemoval
    const removed = await runAll(watchState(), removalDoc, goneAdapter)
    expect(removed.status).toBe('succeeded')
    expect(changesOf(removed)).toEqual({
      baseline: false,
      added: [],
      removed: [{ text: 'New park opening' }],
    })
  })

  test('normalisation collapses whitespace and keeps case (the key hashes normalised text)', async () => {
    const doc = makeWatchDoc()
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([noticesPage(['Water    outage on Monday'])]) // double space
    adapter.seenItems = store
    const baseline = await runAll(watchState(), doc, adapter)
    committedFrom(store, baseline.watchCommit as WatchCompareResult)

    // The same item with collapsed whitespace is NOT new…
    const tidy = await runAll(watchState(), doc, makeAdapter([noticesPage(['Water outage on Monday'])]).adapter)
    expect(changesOf(tidy).added).toEqual([])
    // …but case is kept: a different CASE is a different item.
    const { adapter: cased } = makeAdapter([noticesPage(['WATER outage on Monday'])])
    cased.seenItems = store
    const recased = await runAll(watchState(), doc, cased)
    expect(changesOf(recased).added.map((item) => item.text)).toEqual(['WATER outage on Monday'])
  })

  test('key fields key a table row: a changed non-key field does not re-report', async () => {
    const doc = tableDoc()
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([ordersPage([{ orderNumber: 'A-1', status: 'pending' }])])
    adapter.seenItems = store
    const baseline = await runAll(watchState(), doc, adapter)
    expect(baseline.watchCommit?.baseline).toBe(true)
    committedFrom(store, baseline.watchCommit as WatchCompareResult)

    // The order SHIPPED (a non-key field changed): the key is the same, so
    // nothing is new.
    const { adapter: shipped } = makeAdapter([ordersPage([{ orderNumber: 'A-1', status: 'shipped' }])])
    shipped.seenItems = store
    const same = await runAll(watchState(), doc, shipped)
    expect(changesOf(same)).toEqual({ baseline: false, added: [], removed: [] })

    // A new order number IS a new item; the item keeps its fields.
    const { adapter: grown } = makeAdapter([
      ordersPage([
        { orderNumber: 'A-1', status: 'shipped' },
        { orderNumber: 'A-2', status: 'pending' },
      ]),
    ])
    grown.seenItems = store
    const grownState = await runAll(watchState(), doc, grown)
    expect(changesOf(grownState).added).toEqual([{ text: 'A-2 pending', fields: { orderNumber: 'A-2', status: 'pending' } }])
    // The keys still hash only the KEY fields.
    expect(grownState.watchCommit?.keys).toHaveLength(2)
  })

  test('a key field the page does not carry fails the compare at run time (the columns drifted)', async () => {
    const doc = tableDoc({ key: ['orderNumber', 'total'] })
    const { adapter } = makeAdapter([ordersPage([{ orderNumber: 'A-1', status: 'pending' }])])
    const state = await runAll(watchState(), doc, adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.STEP_FAILED)
    expect(state.failure?.message).toContain('total')
    expect(state.watchCommit).toBeUndefined()
  })

  test('a table without `key` hashes the whole normalised row text (decision 1)', async () => {
    const doc = tableDoc({ key: undefined })
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([ordersPage([{ orderNumber: 'A-1', status: 'pending' }])])
    adapter.seenItems = store
    const baseline = await runAll(watchState(), doc, adapter)
    expect(baseline.watchCommit?.baseline).toBe(true)
    committedFrom(store, baseline.watchCommit as WatchCompareResult)

    // A changed FIELD changes the whole row text → a new item.
    const { adapter: changed } = makeAdapter([ordersPage([{ orderNumber: 'A-1', status: 'shipped' }])])
    changed.seenItems = store
    const next = await runAll(watchState(), doc, changed)
    expect(changesOf(next).added.map((item) => item.text)).toEqual(['A-1 shipped'])
  })
})

// ---------------------------------------------------------------------------
// Task 2.3: broken page (design decision 5)
// ---------------------------------------------------------------------------

describe('broken page waits for repair (design decision 5 + add-repair-flow task 1.2)', () => {
  test('a missing container waits page-changed (list-missing), no retry, pausing the schedule whatever the policy says', async () => {
    const doc = makeWatchDoc(undefined, { onFailure: { retry: 2, then: 'stop' } })
    // The board TEXT is there, but the list CONTAINER (role "list") is
    // gone — the source extract cannot find its scope's container.
    const { adapter } = makeAdapter([{ urlPrefix: SITE_PREFIX, elements: [{ text: 'Notices board' }] }])
    const state = await runAll(watchState(), doc, adapter)

    // add-repair-flow (task 1.2): the broken Watch page is the page having
    // changed — the run WAITS for repair instead of failing-and-notifying.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.failure?.pageChanged).toBe('list-missing')
    expect(state.failure?.stepId).toBe('rows')
    expect(state.failure?.message).toContain('watched list')
    expect(state.failure?.message).toContain('check_updates')
    // No retry despite onFailure.retry: 2 — ONE entry for the extract.
    expect(state.log.filter((e) => e.stepId === 'rows')).toHaveLength(1)
    // The schedule pauses regardless of onFailure.then: "stop" — the forced
    // pause carries from the old FAIL path onto the WAIT path.
    expect(state.pauseSchedule).toBe(true)
    expect(state.watchCommit).toBeUndefined()
  })

  test('broken-page ignores onFail: request_sign_in — a missing list waits for repair, never a sign-in request', async () => {
    const doc = makeWatchDoc(undefined, {}, { onFail: 'request_sign_in' })
    const { adapter } = makeAdapter([{ urlPrefix: SITE_PREFIX, elements: [{ text: 'Notices board' }] }])
    adapter.armSignInSignal('sign-in form present') // even WITH a form: the list is gone
    const state = await runAll(watchState(), doc, adapter)
    // add-repair-flow (task 1.2): the page-changed wait, not a sign-in wait.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.failure?.pageChanged).toBe('list-missing')
    expect(state.pauseSchedule).toBe(true)
  })

  test('an empty list without allowEmpty is a broken page and waits page-changed, pausing the schedule', async () => {
    const doc = makeWatchDoc()
    const { adapter } = makeAdapter([noticesPage([])]) // container found, zero rows
    const state = await runAll(watchState(), doc, adapter)
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(state.failure?.pageChanged).toBe('list-missing')
    expect(state.failure?.stepId).toBe('rows')
    expect(state.failure?.message).toContain('empty list')
    expect(state.pauseSchedule).toBe(true)
    const entry = state.log.find((e) => e.stepId === 'rows')
    expect(entry?.status).toBe('failed')
    expect(entry?.outcome).toBe('page-changed')
  })

  test('an empty list WITH allowEmpty succeeds with no changes', async () => {
    const doc = makeWatchDoc({ allowEmpty: true })
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([noticesPage([])])
    adapter.seenItems = store
    const state = await runAll(watchState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    // First check on an empty store: a baseline of ZERO items.
    expect(changesOf(state)).toEqual({ baseline: true, added: [], removed: [] })
    expect(state.watchCommit?.keys).toEqual([])
    expect(state.watchCommit?.savedCopy).toEqual([])
    // The store was only read.
    expect(store.snapshot(WATCH_WF)).toEqual({ fingerprint: null, items: [], seen: [] })
  })

  test('an empty allowed list after a baseline reports no changes (the second check)', async () => {
    const doc = makeWatchDoc({ allowEmpty: true })
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday'])])
    adapter.seenItems = store
    const baseline = await runAll(watchState(), doc, adapter)
    expect(baseline.watchCommit?.baseline).toBe(true)
    committedFrom(store, baseline.watchCommit as WatchCompareResult)

    const { adapter: emptied } = makeAdapter([noticesPage([])])
    emptied.seenItems = store
    const emptiedState = await runAll(watchState(), doc, emptied)
    expect(emptiedState.status).toBe('succeeded')
    expect(changesOf(emptiedState)).toEqual({ baseline: false, added: [], removed: [] })
  })

  test('an ambiguous container is AMBIGUOUS_MATCH (structural) — and now waits page-changed', async () => {
    const doc = makeWatchDoc()
    const doubled: FakePageScript = {
      urlPrefix: SITE_PREFIX,
      elements: [
        { id: 'a', role: 'list', text: 'Notices board' },
        { id: 'b', role: 'list', text: 'Notices board' },
        { inside: 'a', locators: ['css=ul.notices li'], text: 'Item' },
      ],
    }
    const { adapter } = makeAdapter([doubled])
    const state = await runAll(watchState(), doc, adapter)
    // add-repair-flow (task 1.2): an ambiguity is repairable — the compare
    // step's scope ambiguity waits for repair (no forced pause: only
    // list-missing carries decision 5's flag).
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    expect(state.failure?.code).toBe(FAILURE_CODES.AMBIGUOUS_MATCH)
    expect(state.failure?.pageChanged).toBe('ambiguous')
    expect(state.pauseSchedule).toBeUndefined()
  })

  test('the compare re-reads the page: a list that vanished between the extract and the compare waits for repair', async () => {
    // The compare executor re-reads the watched list through the same
    // scoped target; its own gate catches a page that broke mid-run.
    const doc = makeWatchDoc()
    const script = noticesPage(['Water outage on Monday'])
    const { adapter } = makeAdapter([script])
    const started = await startRun(doc, {}, watchState(), opts(adapter))
    expect(started.status).toBe('running') // the navigate passed
    let current = started
    for (let guard = 0; guard < 5 && current.status === 'running'; guard++) {
      current = await advance(current, doc, adapter, { type: 'step-completed' }, { now: () => adapter.clock.now() })
      if (current.status === 'running' && current.stepIndex === 2) {
        // The extract passed; the page broke before the compare ran (the
        // session reads its script's elements live, so mutating the script
        // is how the fake models a page that changed).
        script.elements = []
      }
    }
    // add-repair-flow (task 1.2): the vanished list waits for repair.
    expect(current.status).toBe('ask-human')
    expect(current.waiting?.reason).toBe('page-changed')
    expect(current.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(current.failure?.pageChanged).toBe('list-missing')
    expect(current.failure?.stepId).toBe('check_updates')
    expect(current.failure?.message).toContain('matches no visible container')
    expect(current.pauseSchedule).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Task 2.2: compute, don't write (design decision 2)
// ---------------------------------------------------------------------------

describe('the seen store is only read (design decision 2)', () => {
  test('a successful compare leaves the store untouched and records its reads', async () => {
    const doc = makeWatchDoc()
    const store = new FakeSeenItems()
    store.seed(WATCH_WF, {
      fingerprint: fingerprintOf(doc),
      items: [{ text: 'Old notice' }],
      seen: ['k-old'],
    })
    const { adapter } = makeAdapter([noticesPage(['Old notice', 'Fresh notice'])])
    adapter.seenItems = store
    const state = await runAll(watchState(), doc, adapter)

    expect(state.status).toBe('succeeded')
    // The store is EXACTLY what was seeded — committing is the host's move.
    expect(store.snapshot(WATCH_WF)).toEqual({
      fingerprint: fingerprintOf(doc),
      items: [{ text: 'Old notice' }],
      seen: ['k-old'],
    })
    // Both port methods served the compare (load, then lookup).
    expect(store.loadCalls).toEqual([WATCH_WF])
    expect(store.lookupCalls).toEqual([{ workflowId: WATCH_WF, keys: state.watchCommit?.keys ?? [] }])
  })

  test('a later step failing after compare keeps watchCommit on the state — and the store untouched', async () => {
    const base = makeWatchDoc()
    const doc = makeDoc([...base.steps, { id: 'boom', type: 'assert', target: { locators: ['css=#gone'] }, expect: { textVisible: 'Never there' } }], {
      id: WATCH_WF,
      kind: 'watch',
      name: base.name,
      inputs: {},
    })
    const store = new FakeSeenItems()
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday'])])
    adapter.seenItems = store
    const state = await runAll(watchState(), doc, adapter)

    // add-repair-flow (task 1.2): the later step's target miss (css=#gone)
    // now WAITS page-changed instead of failing — a waiting run is equally
    // not `succeeded`, which is what the store-untouched guarantee needs.
    expect(state.status).toBe('ask-human')
    expect(state.waiting?.reason).toBe('page-changed')
    // The compare PASSED (its result rides the state)…
    expect(state.watchCommit).toBeDefined()
    expect(state.watchCommit?.baseline).toBe(true)
    // …but the store is untouched: the host commits only on `succeeded`.
    expect(store.snapshot(WATCH_WF)).toEqual({ fingerprint: null, items: [], seen: [] })
  })

  test('startRun clears a stale watchCommit from an abandoned pass', async () => {
    const doc = makeWatchDoc()
    const stale: WatchCompareResult = { fingerprint: 'stale', baseline: false, added: [], removed: [], keys: ['k'], savedCopy: [] }
    const state = await runAll(watchState({ watchCommit: stale }), doc, makeAdapter([noticesPage(['Item'])]).adapter)
    expect(state.watchCommit?.fingerprint).toBe(fingerprintOf(doc))
    expect(state.watchCommit?.fingerprint).not.toBe('stale')
  })

  test('a compare without a seen-items store fails naming the port (SEEN_ITEMS_UNAVAILABLE)', async () => {
    const { adapter } = makeAdapter([noticesPage(['Item'])])
    adapter.seenItems = null
    const state = await runAll(watchState(), makeWatchDoc(), adapter)
    expect(state.status).toBe('failed-and-notified')
    expect(state.failure?.code).toBe(FAILURE_CODES.SEEN_ITEMS_UNAVAILABLE)
    expect(state.failure?.message).toContain('seen-items')
  })

  test('a succeeded watch state round-trips through JSON — the host persists watchCommit verbatim', async () => {
    const { adapter } = makeAdapter([noticesPage(['Water outage on Monday', 'New park opening'])])
    const state = await runAll(watchState(), makeWatchDoc(), adapter)
    expect(state.status).toBe('succeeded')
    const restored = expectJsonRoundTrip(state)
    expect(restored.watchCommit).toEqual(state.watchCommit)
    // The changes variable is a plain JSON string, so it round-trips too.
    expect(restored.vars['check_updates']).toEqual(state.vars['check_updates'])
  })
})
