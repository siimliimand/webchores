/**
 * add-watch-workflows task 3.5 tests — the extension-side scenarios through
 * the REAL host + REAL machine + REAL stores over MemoryDriver:
 *
 * - the seen-items commit is atomic with the succeeded terminal record
 *   (design decision 2): a run that fails or "crashes" after `compare`
 *   leaves the store untouched, so the restarted/next run reports the same
 *   items once; after the commit nothing re-reports; a diagnostic (trial)
 *   run never commits;
 * - a fingerprint change resets the baseline (decision 4): the first check
 *   under a new fingerprint saves a baseline and sends no change alert;
 * - the 5,000-key cap evicts keys NOT present in the latest saved copy,
 *   oldest first, and never drops a present item (decision 3);
 * - a broken page pauses the schedule whatever the failure policy says
 *   (decision 5 — the interpreter sets `pauseSchedule`, the host pauses);
 * - the notice decision (decision 8): changes always notify, baseline and
 *   no-change runs follow the autonomy level;
 * - the outbox entry's watch fields (task 3.2): count-only without
 *   `includeChanges`, lines under it — capped at 50 lines / 10 KB with an
 *   "and N more" truncation line.
 */

import { describe, expect, test } from 'vitest'
import { FAILURE_CODES, type FakePageScript } from '@bwa/interpreter'
import {
  compareFingerprint,
  validateWorkflow,
  workflowDocumentSchema,
  type WorkflowDocument,
} from '@bwa/workflow-schema'
import {
  isRunResultOutboxEntry,
  loadActiveRun,
  loadResultOutbox,
  loadRunHistory,
  loadSchedules,
  saveAutonomyState,
  saveSchedule,
  type RunResultOutboxEntry,
} from '../lib/stores'
import { makeHarness, portalDomain, type HostHarness } from './fakes'
import { loadWatchEntry, MAX_WATCH_KEYS, saveWatchEntry, storageSeenItems } from './watchStore'

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const WATCH_WF = 'wf_watch_host'
const NOTICE_URL = `https://${portalDomain()}/notices`

/** The notices list page, shaped like the interpreter's watch tests. */
function noticesPage(items: string[], boardVisible = true): FakePageScript {
  return {
    urlPrefix: NOTICE_URL,
    elements: [
      ...(boardVisible
        ? [{ text: 'Notices board' }, { id: 'board', role: 'list', text: 'Notices board' }]
        : [{ text: 'Notices board' }]), // board TEXT visible, the role=list CONTAINER gone (the broken-page staging)
      ...items.map((text) => ({ inside: 'board', locators: ['css=ul.notices li'], text })),
    ],
  }
}

/**
 * Swaps what the staged page shows, IN PLACE: a fake session captures the
 * SCRIPT OBJECT at open time (navigate reuse), so the page mutates by
 * replacing the script's `elements` — never the pages array's entries.
 */
function showPage(h: HostHarness, items: string[], boardVisible = true): void {
  const page = h.pages[0]
  if (page === undefined) throw new Error('no page staged')
  page.elements = noticesPage(items, boardVisible).elements ?? []
}

/**
 * A VALID watch document through the one validator: navigate → scoped
 * extract (the watched list) → compare (+ extra steps: a failing assert
 * AFTER the compare, or the email output declaring includeChanges).
 */
function makeWatchDoc(
  opts: {
    version?: number
    report?: 'new' | 'new_and_removed'
    extraSteps?: Array<Record<string, unknown>>
    onFailure?: { retry: number; then: 'stop' | 'pause_and_notify' }
  } = {},
): WorkflowDocument {
  const raw = {
    id: WATCH_WF,
    schema: '1.0',
    version: opts.version ?? 1,
    name: 'Watch the notices',
    kind: 'watch',
    permissions: { domains: [portalDomain()], writes: false },
    inputs: {},
    ...(opts.onFailure !== undefined ? { onFailure: opts.onFailure } : {}),
    steps: [
      {
        id: 'go',
        type: 'navigate',
        url: NOTICE_URL,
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
      {
        id: 'check_updates',
        type: 'compare',
        source: 'rows_var',
        ...(opts.report !== undefined ? { report: opts.report } : {}),
      },
      ...(opts.extraSteps ?? []),
    ],
  }
  const validation = validateWorkflow(raw)
  if (!validation.ok) {
    throw new Error(
      `watch fixture doc must validate: ${validation.errors.map((issue) => `${issue.code} at ${issue.path}: ${issue.message}`).join('; ')}`,
    )
  }
  return workflowDocumentSchema.parse(raw)
}

/** The email output step declaring includeChanges (the change-lines variant). */
function notifyStep(): Record<string, unknown> {
  return {
    id: 'notify',
    type: 'output',
    kind: 'email_notice',
    subject: 'Notices',
    includeChanges: true,
  }
}

/** The fingerprint the store must hold for a check to be a normal compare. */
function fingerprintOf(doc: WorkflowDocument): string {
  const fp = compareFingerprint(doc)
  if (fp === null) throw new Error('fixture broken: a watch doc always has a fingerprint')
  return fp
}

/** The harness with the adapter's seen-items port pointed at the REAL store. */
async function watchHarness(opts: Parameters<typeof makeHarness>[0] = {}): Promise<HostHarness> {
  const h = await makeHarness(opts)
  h.adapter.seenItems = storageSeenItems()
  return h
}

/** The run-result outbox entries, oldest first. */
async function runResults(): Promise<RunResultOutboxEntry[]> {
  return (await loadResultOutbox()).filter((entry): entry is RunResultOutboxEntry => isRunResultOutboxEntry(entry))
}

/** The LAST run's outbox entry. */
async function lastRunResult(): Promise<RunResultOutboxEntry> {
  const last = (await runResults()).at(-1)
  if (last === undefined) throw new Error('no run-result outbox entry was recorded')
  return last
}

/**
 * Drives the active run to its end: startRun executed step 0; one
 * step-completed event per further step. Extra events after the run ended
 * are no-ops (the slot is empty), so a fixed loop is safe.
 */
async function driveToCompletion(h: HostHarness, steps: number): Promise<void> {
  for (let remaining = steps; remaining > 0; remaining--) {
    await h.host.advanceActive({ type: 'step-completed' })
  }
}

const TWO_ITEMS = ['Water outage on Monday', 'New park opening']

/* ------------------------------------------------------------------ */
/* Commit atomicity (design decision 2)                                */
/* ------------------------------------------------------------------ */

describe('the seen-items commit (tasks 3.1/3.5, design decision 2)', () => {
  test('a successful check commits keys + copy + fingerprint in ONE storage write beside the terminal record', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    await h.activate(makeWatchDoc())

    const started = await h.host.runOnDemand(WATCH_WF)
    expect(started.ok).toBe(true)
    await driveToCompletion(h, 2) // extract + compare

    const entry = await loadWatchEntry(WATCH_WF)
    expect(entry.fingerprint).toBe(fingerprintOf(makeWatchDoc()))
    expect(entry.keys).toHaveLength(2)
    expect(entry.savedCopy.map((item) => item.text)).toEqual(TWO_ITEMS)
    expect(entry.baselineAt).toBeDefined()
    expect(entry.lastCheckAt).toBeDefined()

    // ONE multi-key write carried the history record AND the watch store.
    const commitWrites = h.driver.setManyCalls.filter(
      (keys) => keys.includes('runHistory') && keys.includes('watchItems'),
    )
    expect(commitWrites).toHaveLength(1)

    // The outbox entry: a baseline check sends baselineSavedCount, changeCount 0.
    const result = await lastRunResult()
    expect(result.changeCount).toBe(0)
    expect(result.baselineSavedCount).toBe(2)
  })

  test('a run that FAILS after compare leaves the store untouched — the next check reports the same items once', async () => {
    // The assert AFTER the compare expects the page-level "Vault" text.
    const h = await watchHarness({ pages: [noticesPage(['Water outage on Monday'])] })
    const vaultPage = h.pages[0]
    if (vaultPage !== undefined) (vaultPage.elements ??= []).push({ text: 'Vault' })
    await h.activate(
      makeWatchDoc({
        extraSteps: [{ id: 'after', type: 'assert', expect: { textVisible: 'Vault' } }],
      }),
    )

    // Run 1 SUCCEEDS and commits the baseline ('Water outage on Monday').
    const started = await h.host.runOnDemand(WATCH_WF)
    expect(started.ok).toBe(true)
    await driveToCompletion(h, 3)
    expect((await lastRunResult()).changeCount).toBe(0)
    const baseline = await loadWatchEntry(WATCH_WF)
    expect(baseline.keys).toHaveLength(1)

    // Run 2 finds a NEW item but the assert then fails (the Vault text is
    // gone): failed-and-notified — and the store keeps EXACTLY the baseline.
    showPage(h, ['Water outage on Monday', 'New park opening'])
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 3)
    const failed = (await loadRunHistory()).at(-1)?.state
    expect(failed?.status).toBe('failed-and-notified')
    expect(await loadWatchEntry(WATCH_WF)).toEqual(baseline)

    // Run 3 (the page is fixed): the item the failed run found reports NOW —
    // exactly once.
    showPage(h, ['Water outage on Monday', 'New park opening'])
    const fixedPage = h.pages[0]
    if (fixedPage !== undefined) (fixedPage.elements ??= []).push({ text: 'Vault' })
    const third = await h.host.runOnDemand(WATCH_WF)
    expect(third.ok).toBe(true)
    await driveToCompletion(h, 3)
    const result = await lastRunResult()
    expect(result.summary.status).toBe('succeeded')
    expect(result.changeCount).toBe(1)
    expect((await loadWatchEntry(WATCH_WF)).keys).toHaveLength(2)

    // And a later check does not report it again.
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 3)
    expect((await lastRunResult()).changeCount).toBe(0)
  })

  test('a crashed service worker (compare in flight) restarts, commits once and the items report once', async () => {
    const pages = [noticesPage(TWO_ITEMS)]
    const first = await watchHarness({ pages })
    await first.activate(makeWatchDoc())

    // Drive to the compare step being IN FLIGHT, then "die": the persisted
    // state carries no watchCommit, and the store is untouched.
    const started = await first.host.runOnDemand(WATCH_WF)
    expect(started.ok).toBe(true)
    const runId = started.ok ? started.runId : ''
    // The adapter "opened" the run's page → the persisted registry knows the
    // tab (the recovery's tabAlive check).
    await first.host.automation.openTab(NOTICE_URL, runId)
    await first.host.advanceActive({ type: 'step-completed' }) // extract done, compare in flight
    const dying = await loadActiveRun()
    expect(dying?.stepIndex).toBe(2)
    expect((await loadWatchEntry(WATCH_WF)).keys).toEqual([])

    // --- simulated worker death: a brand-new Host over the SAME storage ---
    const revived = await watchHarness({ pages, storage: first.driver, browser: first.browser })
    await revived.adapter.openPage(NOTICE_URL) // the tab survived the restart
    await revived.host.recoverRuns()

    // The restarted run re-compared, succeeded, committed — exactly once.
    const entry = await loadWatchEntry(WATCH_WF)
    expect(entry.keys).toHaveLength(2)
    const commitWrites = revived.driver.setManyCalls.filter(
      (keys) => keys.includes('runHistory') && keys.includes('watchItems'),
    )
    expect(commitWrites).toHaveLength(1)
    expect((await loadRunHistory()).find((record) => record.runId === dying?.runId)?.state.status).toBe('succeeded')

    // A fresh check over the committed store reports nothing.
    const again = await revived.host.runOnDemand(WATCH_WF)
    expect(again.ok).toBe(true)
    await driveToCompletion(revived, 2)
    expect((await lastRunResult()).changeCount).toBe(0)
  })

  test('a TRIAL run (diagnostic) never consumes the seen items', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    await h.activate(makeWatchDoc())
    // A real check commits the baseline first.
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    const before = await loadWatchEntry(WATCH_WF)
    expect(before.keys).toHaveLength(2)

    // A trial run of the same version: its compare computes (0 new) but the
    // diagnostic must NOT write the store (not even lastCheckAt).
    const trial = await h.host.runOnDemand(WATCH_WF, { trial: true, version: 1 })
    expect(trial.ok).toBe(true)
    await driveToCompletion(h, 2)
    const after = await loadWatchEntry(WATCH_WF)
    expect(after).toEqual(before)
    // And the trial's outbox entry carries no watch fields at all.
    const trialResult = (await runResults()).at(-1)
    expect(trialResult?.summary.status).toBe('succeeded')
    expect(trialResult?.changeCount).toBeUndefined()
    expect(trialResult?.noticeWanted).toBe(false) // diagnostics stay quiet
  })
})

/* ------------------------------------------------------------------ */
/* Baseline reset (design decision 4)                                  */
/* ------------------------------------------------------------------ */

describe('a fingerprint change resets the baseline (task 3.5, decision 4)', () => {
  test('an approved version that changes the report mode baselines on its first check', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    const v1 = makeWatchDoc({ version: 1 })
    await h.activate(v1)
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    expect((await loadWatchEntry(WATCH_WF)).fingerprint).toBe(fingerprintOf(v1))

    // v2 changes the compare's report mode → a DIFFERENT fingerprint.
    const v2 = makeWatchDoc({ version: 2, report: 'new_and_removed' })
    expect(fingerprintOf(v2)).not.toBe(fingerprintOf(v1))
    await h.activate(v2)
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)

    const entry = await loadWatchEntry(WATCH_WF)
    expect(entry.fingerprint).toBe(fingerprintOf(v2))
    const result = await lastRunResult()
    // Baseline: changeCount 0, the baseline marker set; the default level (2)
    // notifies the baseline success like any other success.
    expect(result.changeCount).toBe(0)
    expect(result.baselineSavedCount).toBe(2)
    expect(result.noticeWanted).toBe(true)
  })

  test('a version that only changes the schedule keeps the store: no baseline', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    const v1 = makeWatchDoc({ version: 1 })
    await h.activate(v1)
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    const committedKeys = (await loadWatchEntry(WATCH_WF)).keys

    // v2: identical steps (the SAME fingerprint), new version only.
    const v2 = makeWatchDoc({ version: 2 })
    expect(fingerprintOf(v2)).toBe(fingerprintOf(v1))
    await h.activate(v2)
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)

    const entry = await loadWatchEntry(WATCH_WF)
    expect(entry.fingerprint).toBe(fingerprintOf(v2))
    expect(entry.keys).toEqual(committedKeys) // kept, not reset
    const result = await lastRunResult()
    expect(result.changeCount).toBe(0)
    expect(result.baselineSavedCount).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* The 5,000-key cap (design decision 3)                               */
/* ------------------------------------------------------------------ */

describe('the key cap evicts stale keys, never present ones (task 3.5, decision 3)', () => {
  test('overflow evicts NOT-present keys oldest first; every current key survives', async () => {
    const h = await watchHarness({ pages: [noticesPage(['The one item'])] })
    const doc = makeWatchDoc()
    await h.activate(doc)
    // Seed a FULL store of stale keys under the doc's fingerprint (so the
    // check is a normal compare, not a baseline) with an empty saved copy.
    const stale = Array.from({ length: MAX_WATCH_KEYS }, (_, index) =>
      `stale-${String(index).padStart(4, '0')}`.padEnd(64, '0'),
    )
    await saveWatchEntry(WATCH_WF, { fingerprint: fingerprintOf(doc), keys: stale, savedCopy: [] })

    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)

    const entry = await loadWatchEntry(WATCH_WF)
    const result = await lastRunResult()
    expect(result.changeCount).toBe(1) // the page item was new
    expect(entry.keys).toHaveLength(MAX_WATCH_KEYS) // the cap holds
    // The page item's key was ADDED (never evicted) and the OLDEST stale key
    // went first: exactly one stale key left the store.
    expect(entry.keys.filter((key) => key.startsWith('stale-'))).toHaveLength(MAX_WATCH_KEYS - 1)
    expect(entry.keys.at(-1)).not.toBeNull() // the fresh key sits last (page order)
    expect(entry.keys.some((key) => key.startsWith('stale-0000'))).toBe(false)
    expect(entry.keys.some((key) => key.startsWith('stale-0001'))).toBe(true)
    // The saved copy is the page's items.
    expect(entry.savedCopy.map((item) => item.text)).toEqual(['The one item'])
  })

  test('a present item is never evicted even when the union stays over the cap', async () => {
    const h = await watchHarness({ pages: [noticesPage(['A', 'B', 'C'])] })
    const doc = makeWatchDoc()
    await h.activate(doc)
    // First check: commits the A/B/C keys.
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    const committed = await loadWatchEntry(WATCH_WF)
    const [keyA, keyB, keyC] = committed.keys

    // Overfill with stale keys so the union exceeds the cap.
    const stale = Array.from({ length: MAX_WATCH_KEYS }, (_, index) =>
      `old-${String(index).padStart(4, '0')}`.padEnd(64, '0'),
    )
    await saveWatchEntry(WATCH_WF, { ...committed, keys: [...committed.keys, ...stale] })

    // A check that REMOVES B and C (only A is still on the page): the commit
    // unions the overfull store + A, then evicts oldest-first NOT-present —
    // B and C's keys (gone from the page) and the oldest stale keys.
    showPage(h, ["A"])
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)

    const after = await loadWatchEntry(WATCH_WF)
    expect(after.keys).toHaveLength(MAX_WATCH_KEYS)
    expect(keyA).toBeDefined()
    expect(after.keys).toContain(keyA) // present: NEVER evicted
    expect(after.keys).not.toContain(keyB) // gone from the page: evictable
    expect(after.keys).not.toContain(keyC)
    expect(after.keys.filter((key) => key.startsWith('old-'))).toHaveLength(MAX_WATCH_KEYS - 1)
  })
})

/* ------------------------------------------------------------------ */
/* Broken page pauses the schedule (design decision 5)                 */
/* ------------------------------------------------------------------ */

describe('a broken page pauses the schedule whatever the failure policy says (task 3.5, decision 5 + add-repair-flow task 1.3)', () => {
  test('container gone with onFailure.then: stop — the run WAITS page-changed (list-missing) and the schedule pauses', async () => {
    const h = await watchHarness({ pages: [noticesPage([], false)] }) // the board container is GONE
    const doc = makeWatchDoc({ onFailure: { retry: 0, then: 'stop' } })
    await h.activate(doc)
    // A SCHEDULED workflow: the pause needs a schedule entry to flip.
    await saveSchedule(WATCH_WF, { version: doc.version, enabledAt: h.clock.now().toISOString() })

    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)

    // add-repair-flow (task 1.3): the broken Watch page is the page having
    // changed — the run WAITS for repair (ask-human, reason page-changed,
    // failure.pageChanged 'list-missing') instead of failing-and-notified.
    const waited = (await loadRunHistory()).at(-1)?.state
    expect(waited?.status).toBe('ask-human')
    expect(waited?.waiting?.reason).toBe('page-changed')
    expect(waited?.failure?.code).toBe(FAILURE_CODES.BROKEN_PAGE)
    expect(waited?.failure?.pageChanged).toBe('list-missing')
    // Decision 5's forced pause carries from the old FAIL path onto the
    // WAIT path: the interpreter flags it, the host pauses the schedule.
    expect(waited?.pauseSchedule).toBe(true)
    expect((await loadSchedules())[WATCH_WF]?.paused).toBe(true)
    // The seen store is untouched (a broken page is never "no changes").
    expect((await loadWatchEntry(WATCH_WF)).fingerprint).toBeNull()
  })
})

/* ------------------------------------------------------------------ */
/* The notice decision (design decision 8)                             */
/* ------------------------------------------------------------------ */

describe('the notice decision (task 3.5, decision 8)', () => {
  test('changes notify even at level 3 (quiet); baseline and no-change respect the level', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    await h.activate(makeWatchDoc())
    await saveAutonomyState(WATCH_WF, {
      level: 3,
      cleanStreak: 0,
      since: h.clock.now().toISOString(),
    })

    // 1st check: baseline → the level decides → level 3 is quiet.
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    expect((await lastRunResult()).baselineSavedCount).toBe(2)
    expect((await lastRunResult()).noticeWanted).toBe(false)

    // 2nd check: no changes → quiet.
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    expect((await lastRunResult()).changeCount).toBe(0)
    expect((await lastRunResult()).noticeWanted).toBe(false)

    // 3rd check: a NEW item → the change alert fires DESPITE level 3.
    showPage(h, [...TWO_ITEMS, "Street fair on Saturday"])
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)
    const result = await lastRunResult()
    expect(result.changeCount).toBe(1)
    expect(result.baselineSavedCount).toBeUndefined()
    expect(result.noticeWanted).toBe(true)
  })
})

/* ------------------------------------------------------------------ */
/* The outbox entry's watch fields (task 3.2, design decision 7)       */
/* ------------------------------------------------------------------ */

describe('changeCount / changeLines in the outbox entry (task 3.5, decision 7)', () => {
  test('without includeChanges: the count only — no item text anywhere in the entry', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    await h.activate(makeWatchDoc())
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2) // baseline
    showPage(h, [...TWO_ITEMS, "Street fair on Saturday"])
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 2)

    const result = await lastRunResult()
    expect(result.changeCount).toBe(1)
    expect(result.changeLines).toBeUndefined()
    // No item text left the device: the entry (log included) never quotes one.
    expect(JSON.stringify(result)).not.toContain('Street fair')
    expect(JSON.stringify(result)).not.toContain('Water outage')
  })

  test('with includeChanges: the changed items render as lines (added first, then removed)', async () => {
    const h = await watchHarness({ pages: [noticesPage(TWO_ITEMS)] })
    // `new_and_removed`: removals classify (and their lines render, prefixed).
    await h.activate(makeWatchDoc({ report: 'new_and_removed', extraSteps: [notifyStep()] }))
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 3) // compare + output
    // Baseline: nothing changed → no lines.
    expect((await lastRunResult()).changeLines).toBeUndefined()

    showPage(h, ["Water outage on Monday", "Street fair on Saturday"])
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 3)

    const result = await lastRunResult()
    expect(result.changeCount).toBe(1)
    expect(result.changeLines).toEqual(['Street fair on Saturday', 'removed: New park opening'])
  })

  test('truncation: over 50 lines the device appends "and N more"; the 10 KB budget holds', async () => {
    const many = Array.from({ length: 60 }, (_, index) => `item number ${index + 1}`)
    const h = await watchHarness({ pages: [noticesPage(['seed'])] })
    await h.activate(makeWatchDoc({ extraSteps: [notifyStep()] }))
    await h.host.runOnDemand(WATCH_WF) // baseline: the seed item
    await driveToCompletion(h, 3)

    showPage(h, many)
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 3)
    const result = await lastRunResult()
    expect(result.changeCount).toBe(60)
    expect(result.changeLines).toHaveLength(50)
    expect(result.changeLines?.at(-1)).toBe('and 11 more')

    // The byte cap: long lines stop the list early and the marker still fits.
    const huge = Array.from({ length: 40 }, (_, index) => `${'x'.repeat(400)}-${index}`)
    showPage(h, huge)
    await h.host.runOnDemand(WATCH_WF)
    await driveToCompletion(h, 3)
    const bigResult = await lastRunResult()
    const lines = bigResult.changeLines ?? []
    const totalBytes = lines.reduce((sum, line) => sum + new TextEncoder().encode(line).length, 0)
    expect(totalBytes).toBeLessThanOrEqual(10 * 1024)
    expect(lines.length).toBeLessThanOrEqual(50)
    expect(lines.at(-1)).toMatch(/^and \d+ more$/)
  })
})
