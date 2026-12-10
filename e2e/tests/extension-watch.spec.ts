import type { BrowserContext, Page } from 'playwright'

import type { WorkflowDocument } from '@bwa/workflow-schema'

import { expect, test } from '../support/fixtures.js'
import { getBackground, portalUrl, type ExtensionSession, type Portal } from '../support/harness.js'
import {
  E2E_DOMAIN,
  STORAGE_KEYS,
  approveViaBackground,
  importViaBackground,
  openSidePanel,
  panelRequest,
  pollFor,
  readAlarms,
  readStorage,
  validateWorkflowAgainstSchema,
  type OutboxEntryMirror,
  type RunHistoryRecord,
} from '../support/runner.js'

/**
 * The Watch workflow host, end to end in a real headless Chromium with the
 * REAL apps/extension build (e2e auto-grant variant): add-watch-workflows
 * task 5.2's five scenarios against the fixture portal's `/notices` board
 * (task 5.1 — a list that grows on demand via `?items=N`, empties via
 * `?items=0` and loses its container via `?broken=1`).
 *
 * The workflow documents are built in-test against schema v1 and validated
 * with the one validator; import → approve → run on demand go through the
 * REAL protocol handlers (the panel-UI flow is pinned by the golden-path
 * spec). Every test boots its own extension profile AND its own portal
 * instance, so each test starts from a fresh 3-item board and a fresh seen
 * store — no shared board counts.
 *
 * What "reported" means here: the device is UNPAIRED, so no notice email is
 * sent anywhere — the run-result OUTBOX ENTRY is the notice's seed and the
 * observable the harness has. Its watch fields (task 3.2) carry the verdict:
 * `changeCount` (the new-item count), `baselineSavedCount` (present ONLY on
 * a baseline check) and `changeLines` (present only under `includeChanges`,
 * which no document here declares — the count-only notice shape, so no item
 * text may ever appear in the entry). The side panel's Watch row (task 3.4)
 * is asserted as the user-visible half.
 */

test.describe('extension watch', () => {
  test.setTimeout(120_000)

  /* ---------------------------------------------------------------- */
  /* The notices board                                                 */
  /* ---------------------------------------------------------------- */

  /**
   * Grows the fixture board to `count` items (and remembers it): the run's
   * later plain `/notices` navigation renders exactly N rows. MUST happen
   * BEFORE triggering a run — the run reads whatever the board serves.
   */
  async function growBoard(portal: Portal, count: number): Promise<void> {
    const response = await fetch(`${portal.baseUrl}/notices?items=${count}`)
    expect(response.status, `growing the notices board to ${count} items`).toBe(200)
  }

  /**
   * Closes the previous check's kept automation tab(s). The adapter REUSES a
   * live tab whose requested URL matches (`openPage` with
   * `reuseExisting: true` returns the existing session without navigating),
   * so a second check against the SAME fixed URL would otherwise read the
   * FIRST load's DOM and never see the grown board. A real daily watch meets
   * its page fresh — the tab does not survive overnight — so closing the
   * kept tab test-side between checks is what gives the next check its own
   * load of the board. Only safe AFTER the run is terminal (runCheck polls
   * to terminal before returning).
   */
  async function closeKeptRunTabs(extension: ExtensionSession, origin: string): Promise<void> {
    for (const page of extension.context.pages()) {
      if (page.url().startsWith(origin)) await page.close().catch(() => undefined)
    }
  }

  /* ---------------------------------------------------------------- */
  /* The workflow document                                             */
  /* ---------------------------------------------------------------- */

  interface WatchDocOptions {
    /** Where the check navigates; the plain board by default. */
    navigatePath?: string
    /** compare's allowEmpty (absent = false). */
    allowEmpty?: boolean
    /** The document-level failure policy (absent = the schema default). */
    onFailureThen?: 'stop' | 'pause_and_notify'
    /** Adds a daily 08:00 UTC schedule trigger with the early check OFF, so the pause scenario has a schedule to pause (and no time-dependent alarm can fire mid-test: the next occurrence is the next 08:00, `earlyCheck: false` arms no morning probe). */
    scheduled?: boolean
    id?: string
    name?: string
  }

  /**
   * The Watch under-test shape: navigate → scoped table extract (the watched
   * list) → compare keyed by the table's `Notice` column → count-only
   * `email_notice` (NO includeChanges: the changed lines must never leave
   * the device). The board table is a real `<table>` captioned "Notices"
   * with a `Notice`/`Summary` header row, so the `key` fields exist.
   */
  function watchNoticesDoc(origin: string, opts: WatchDocOptions = {}): WorkflowDocument {
    return validateWorkflowAgainstSchema({
      id: opts.id ?? 'e2e_watch_notices',
      schema: '1.0',
      version: 1,
      name: opts.name ?? 'Watch the notices board',
      kind: 'watch',
      ...(opts.scheduled === true
        ? { trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', earlyCheck: false } }
        : {}),
      permissions: { domains: [E2E_DOMAIN], writes: false },
      inputs: {},
      ...(opts.onFailureThen !== undefined ? { onFailure: { retry: 0, then: opts.onFailureThen } } : {}),
      steps: [
        {
          id: 'go',
          type: 'navigate',
          url: `${origin}${opts.navigatePath ?? '/notices'}`,
          expect: { textVisible: 'Notices' },
        },
        {
          id: 'rows',
          type: 'extract',
          set: 'rows',
          target: { locators: ['css=tbody tr'], within: { role: 'table', containsText: 'Notices' } },
          expect: { elementPresent: 'css=tbody tr' },
        },
        {
          id: 'check',
          type: 'compare',
          source: 'rows',
          key: ['Notice'],
          ...(opts.allowEmpty === true ? { allowEmpty: true } : {}),
        },
        {
          id: 'notify',
          type: 'output',
          kind: 'email_notice',
          to: 'owner',
          subject: 'New notices on the portal',
        },
      ],
    })
  }

  /* ---------------------------------------------------------------- */
  /* Driving one check                                                 */
  /* ---------------------------------------------------------------- */

  /** The run-result outbox entry's watch fields (add-watch-workflows task 3.2). */
  interface WatchRunResultMirror extends OutboxEntryMirror {
    noticeWanted: boolean
    changeCount?: number
    baselineSavedCount?: number
    changeLines?: string[]
    /** Null while the run only WAITS (the repair wait keeps it open). */
    finishedAt?: string | null
  }

  /** The terminal history record for one run id (the runner's poll shape). */
  async function terminalRecord(panel: Page, runId: string): Promise<RunHistoryRecord> {
    const record = await pollFor<RunHistoryRecord | undefined>(
      `run ${runId} reaching a terminal state`,
      async () =>
        ((await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []).find(
          (candidate) => candidate.runId === runId && candidate.state.status !== 'queued' && candidate.state.status !== 'running',
        ),
      (found) => found !== undefined,
      60_000,
    )
    return record as RunHistoryRecord
  }

  /** The run-result outbox entry for one run id (kind absent counts as run-result). */
  async function outboxEntryFor(panel: Page, runId: string): Promise<WatchRunResultMirror> {
    const entry = await pollFor<WatchRunResultMirror | undefined>(
      `the run-result outbox entry for run ${runId}`,
      async () =>
        ((await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []).find(
          (candidate) => (candidate.kind ?? 'run-result') === 'run-result' && candidate.runId === runId,
        ) as WatchRunResultMirror | undefined,
      (found) => found !== undefined,
      30_000,
    )
    return entry as WatchRunResultMirror
  }

  /**
   * One check: run on demand through the REAL protocol handler, wait for the
   * terminal history record and the outbox entry, return both. The reply
   * only arrives after the run's FIRST step executed (the handler awaits
   * maybeStartNext) — the polling below is the source of truth, not the
   * reply's timing.
   */
  async function runCheck(
    panel: Page,
    workflowId: string,
  ): Promise<{ record: RunHistoryRecord; entry: WatchRunResultMirror }> {
    const reply = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId,
    })
    expect(reply.ok, reply.error).toBe(true)
    const runId = reply.runId ?? ''
    expect(runId, 'run-on-demand returned a run id').not.toBe('')
    const record = await terminalRecord(panel, runId)
    const entry = await outboxEntryFor(panel, runId)
    return { record, entry }
  }

  /** Import → approve through the background's REAL handlers (hold-spec pattern). */
  async function importAndApprove(panel: Page, doc: WorkflowDocument): Promise<void> {
    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, doc.version)
  }

  /* ---------------------------------------------------------------- */
  /* The service-worker restart                                        */
  /* ---------------------------------------------------------------- */

  /**
   * Restart the extension's MV3 background service worker WITHOUT tearing
   * down the browser: the worker's CDP target is closed (the same death an
   * idle MV3 worker suffers), and the open panel's status poll revives a
   * FRESH one. Proof of the restart: a marker planted in the OLD worker's
   * in-memory global MUST be gone from the worker `getBackground` hands
   * back — a merely-warm worker would still carry it. (No harness helper
   * existed for this; the full context relaunch of the runner-hold spec
   * would also work but restarts far more than the worker.)
   */
  async function restartBackgroundWorker(context: BrowserContext): Promise<void> {
    const oldWorker = await getBackground(context)
    const marker = `sw-restart-${Date.now()}`
    await oldWorker.evaluate((value: string) => {
      ;(globalThis as { __e2eSwMarker?: string }).__e2eSwMarker = value
    }, marker)
    const browser = context.browser()
    if (browser === null) throw new Error('the persistent context exposes no browser for a CDP session')
    const cdp = await browser.newBrowserCDPSession()
    try {
      // `ServiceWorker.stopAllWorkers` no longer exists in this build's CDP;
      // closing the worker's TARGET stops the service worker the same way.
      const { targetInfos } = await cdp.send('Target.getTargets')
      const workerTargets = targetInfos.filter(
        (target) => target.type === 'service_worker' && target.url.startsWith('chrome-extension://'),
      )
      if (workerTargets.length === 0) throw new Error('no extension service-worker target found to stop')
      for (const target of workerTargets) {
        await cdp.send('Target.closeTarget', { targetId: target.targetId })
      }
    } finally {
      await cdp.detach().catch(() => undefined)
    }
    await pollFor<string | null>(
      'a revived service worker without the old worker in-memory marker',
      async () => {
        try {
          const worker = await getBackground(context)
          return await worker.evaluate(() => (globalThis as { __e2eSwMarker?: string }).__e2eSwMarker ?? null)
        } catch {
          return 'stale-worker-handle'
        }
      },
      (left) => left === null,
      30_000,
    )
  }

  /* ---------------------------------------------------------------- */
  /* Scenario 1 — baseline                                             */
  /* ---------------------------------------------------------------- */

  test('baseline: the first check saves the baseline and reports nothing', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = watchNoticesDoc(origin) // the fresh board serves 3 items
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    const { record, entry } = await runCheck(panel, doc.id)
    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')

    // The baseline verdict in the entry the flush would deliver: NOTHING
    // reported, the baseline marker with the saved count. The device is
    // unpaired so no notice email exists — these fields are the notice's
    // observable seed (a baseline notice would render from exactly them).
    expect(entry.changeCount).toBe(0)
    expect(entry.baselineSavedCount).toBe(3)
    expect(entry.changeLines).toBeUndefined()
    // Count-only notice shape: no item text ANYWHERE in the entry — the
    // summary, the watch fields AND the whole per-step log (the watch spec's
    // guarantee: "no item text may ever appear in the entry"). That includes
    // add-repair-flow task 1.1's matched-name identity field (regression-2
    // fix): a matched TABLE ROW's accessible name is its whole row text, so
    // the resolver logs a row's matchedRole only and never a matchedName.
    expect(JSON.stringify(entry)).not.toContain('Notice #')

    // The side panel's Watch row (task 3.4): baseline date + last check,
    // and no "latest new items" block on a baseline.
    const row = panel.locator('.workflow-row', { hasText: doc.name })
    const watchStatus = row.locator('.watch-status')
    await expect(watchStatus).toBeVisible({ timeout: 15_000 })
    await expect(watchStatus.getByText(/^Baseline saved/)).toBeVisible()
    await expect(watchStatus.getByText(/^Last checked/)).toBeVisible()
    await expect(watchStatus.locator('.watch-new-items')).toHaveCount(0)
  })

  /* ---------------------------------------------------------------- */
  /* Scenario 2 — one new item, reported exactly once                  */
  /* ---------------------------------------------------------------- */

  test('one new item is reported exactly once; the next check does not re-report', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = watchNoticesDoc(origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    // Baseline first (fresh store): saves the 3 items, reports nothing.
    const baseline = await runCheck(panel, doc.id)
    expect(baseline.record.state.status).toBe('succeeded')
    expect(baseline.entry.baselineSavedCount).toBe(3)

    // Grow the board by EXACTLY ONE item BEFORE the run, and close the
    // baseline check's kept tab so this check loads the grown page fresh.
    await growBoard(portal, 4)
    await closeKeptRunTabs(extension, origin)
    const { record, entry } = await runCheck(panel, doc.id)
    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')
    expect(entry.changeCount).toBe(1)
    // A normal check, not a new baseline.
    expect(entry.baselineSavedCount).toBeUndefined()
    // Count-only: no includeChanges in the doc → no lines, and the new
    // item's text must not leak into ANYTHING in the entry — the notice
    // payload AND the whole per-step log (the matched-name identity field
    // included: see the baseline scenario's regression-2 comment).
    expect(entry.changeLines).toBeUndefined()
    expect(JSON.stringify(entry)).not.toContain('Notice #4')
    // The change alert is the whole point of watching: it fires regardless
    // of the autonomy level (decision 8), so noticeWanted is true.
    expect(entry.noticeWanted).toBe(true)

    // The panel's Watch row shows the latest check's new item (task 3.4).
    const row = panel.locator('.workflow-row', { hasText: doc.name })
    await expect(
      row.locator('.watch-new-items li', { hasText: 'Notice #4' }),
    ).toBeVisible({ timeout: 15_000 })

    // Run AGAIN without growing: the seen store committed on the succeeded
    // run, so the item must NOT re-report — a quiet check, still not a
    // baseline (the store survived; a lost store would re-baseline here and
    // set baselineSavedCount).
    const quiet = await runCheck(panel, doc.id)
    expect(quiet.record.state.status).toBe('succeeded')
    expect(quiet.entry.changeCount).toBe(0)
    expect(quiet.entry.baselineSavedCount).toBeUndefined()

    // Across the whole history: exactly ONE entry ever reported the item.
    const entries = ((await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []).filter(
      (candidate) => candidate.workflowId === doc.id && (candidate.kind ?? 'run-result') === 'run-result',
    ) as WatchRunResultMirror[]
    expect(entries.filter((candidate) => (candidate.changeCount ?? 0) > 0)).toHaveLength(1)
  })

  /* ---------------------------------------------------------------- */
  /* Scenario 3 — restart in between                                   */
  /* ---------------------------------------------------------------- */

  test('a service-worker restart between checks does not re-report committed items', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = watchNoticesDoc(origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    // Baseline, then grow by one, then the check that REPORTS it.
    const baseline = await runCheck(panel, doc.id)
    expect(baseline.entry.baselineSavedCount).toBe(3)
    await growBoard(portal, 4)
    await closeKeptRunTabs(extension, origin)
    const reporting = await runCheck(panel, doc.id)
    expect(reporting.record.state.status).toBe('succeeded')
    expect(reporting.entry.changeCount).toBe(1)

    // The reporting run ended (the commit rode the terminal record's storage
    // write). Kill the service worker and let the panel revive a fresh one.
    await restartBackgroundWorker(extension.context)

    // The next check runs in the REVIVED worker: the committed seen store
    // lives in chrome.storage, so the item is not re-reported — and the
    // check is not a baseline either (that would prove the store was LOST).
    const after = await runCheck(panel, doc.id)
    expect(after.record.state.status).toBe('succeeded')
    expect(after.entry.changeCount).toBe(0)
    expect(after.entry.baselineSavedCount).toBeUndefined()

    // The panel's Watch row survived the worker death too (device storage,
    // not worker memory): still shows the baseline and the reported item.
    const row = panel.locator('.workflow-row', { hasText: doc.name })
    const watchStatus = row.locator('.watch-status')
    await expect(watchStatus.getByText(/^Baseline saved/)).toBeVisible({ timeout: 15_000 })
    await expect(row.locator('.watch-new-items li', { hasText: 'Notice #4' })).toBeVisible()
  })

  /* ---------------------------------------------------------------- */
  /* Scenario 4 — broken page: page-changed repair wait + pause        */
  /* ---------------------------------------------------------------- */

  test('a broken page waits for repair as page-changed (list-missing) and still pauses the schedule', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    // The broken variant: the page renders WITHOUT the table container at
    // all (the h1 "Notices" is still there, so the navigate expectation
    // passes and the watch list itself is what is gone). `onFailure.then:
    // stop` is the spec scenario's policy — the pause must apply DESPITE it.
    // The trigger gives the pause a schedule to flip; the occurrence alarm
    // is the observable "a further scheduled check would fire".
    // add-repair-flow (tasks 1.2/3.5): a broken page no longer ENDS the run
    // — the extract's broken-page outcome carries the list-missing
    // classification, so the run WAITS `ask-human` (reason `page-changed`)
    // for a repair, the forced schedule pause rides the WAIT path, and the
    // panel's Pending-questions section offers a Repair row.
    const doc = watchNoticesDoc(origin, {
      id: 'e2e_watch_broken',
      name: 'Watch the broken board',
      navigatePath: '/notices?broken=1',
      onFailureThen: 'stop',
      scheduled: true,
    })
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    // Schedule through the REAL handler (approve alone does not arm: the
    // schedule lands via schedule-version, exactly like the panel does).
    const scheduled = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'schedule-version',
      workflowId: doc.id,
      version: doc.version,
    })
    expect(scheduled.ok, scheduled.error).toBe(true)
    // The occurrence alarm is armed — the proof there WAS a schedule.
    await pollFor(
      'the workflow occurrence alarm armed',
      () => readAlarms(extension.context),
      (alarms) => alarms.some((alarm) => alarm.name === `workflow:${doc.id}`),
    )

    const { record, entry } = await runCheck(panel, doc.id)
    // The run WAITS for repair instead of failing: ask-human with the
    // page-changed reason at the watched extract step, classified
    // list-missing and still carrying the BROKEN_PAGE code — never "no
    // changes".
    expect(record.state.status).toBe('ask-human')
    expect(record.state.waiting?.reason).toBe('page-changed')
    expect(record.state.waiting?.stepId).toBe('rows')
    const failure = record.state.failure as { code?: string; pageChanged?: string } | undefined
    expect(failure?.code).toBe('BROKEN_PAGE')
    expect(failure?.pageChanged).toBe('list-missing')
    // The outbox entry is the WAITING record — not a notice: ask-human,
    // unfinished (finishedAt null), the failure named in the summary.
    expect(entry.summary.status).toBe('ask-human')
    expect(entry.finishedAt).toBeNull()
    expect(entry.summary.failure?.code).toBe('BROKEN_PAGE')

    // The seen store is untouched: a broken page never commits a baseline.
    const watchItems = await readStorage<Record<string, { fingerprint: string | null }>>(panel, 'watchItems')
    expect(watchItems?.[doc.id]?.fingerprint ?? null).toBeNull()

    // The schedule STILL paused (the list-missing pause carried onto the
    // wait path — the schedules store's flag — mirrors
    // lib/stores.ts's STORAGE_KEYS.schedules, not in runner.ts's mirror).
    await pollFor<Record<string, { paused?: boolean }>>(
      'the schedule store flagging the workflow paused',
      async () => (await readStorage<Record<string, { paused?: boolean }>>(panel, 'schedules')) ?? {},
      (schedules) => schedules[doc.id]?.paused === true,
    )
    // No further scheduled check can fire: the occurrence alarm was CLEARED
    // (paused schedules hold no alarm; the heartbeat never re-arms one).
    await pollFor(
      'the workflow occurrence alarm cleared',
      () => readAlarms(extension.context),
      (alarms) => !alarms.some((alarm) => alarm.name === `workflow:${doc.id}`),
    )

    // The panel shows BOTH halves: the repair row (the page-changed chip,
    // the classified hint — the same words the repair view's header uses —
    // and the Repair action), and the paused-schedule block with the Resume
    // affordance (task 3.3's UI, driven by the snapshot's paused flag).
    const questionCard = panel.locator('.question-card', { hasText: doc.name })
    await expect(questionCard).toBeVisible({ timeout: 15_000 })
    await expect(questionCard.locator('.chip')).toHaveText('page changed')
    await expect(questionCard).toContainText('The page changed: the list this watch reads is gone.')
    await expect(questionCard.getByRole('button', { name: 'Repair' })).toBeVisible()
    const row = panel.locator('.workflow-row', { hasText: doc.name })
    const paused = row.locator('.paused-schedule')
    await expect(paused).toBeVisible({ timeout: 15_000 })
    await expect(paused).toContainText('schedule is paused')
    await expect(row.getByRole('button', { name: 'Resume schedule' })).toBeEnabled()
  })

  /* ---------------------------------------------------------------- */
  /* Scenario 5 — allowEmpty: an empty inbox succeeds                  */
  /* ---------------------------------------------------------------- */

  test('allowEmpty: an empty inbox inside a found container succeeds with no changes', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = watchNoticesDoc(origin, { id: 'e2e_watch_empty', name: 'Watch the empty inbox', allowEmpty: true })
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    // Baseline on the 3-item board, so the empty check is a real COMPARE
    // (a fresh store would make it a baseline and prove nothing).
    const baseline = await runCheck(panel, doc.id)
    expect(baseline.record.state.status).toBe('succeeded')
    expect(baseline.entry.baselineSavedCount).toBe(3)

    // Empty the board: the table CONTAINER stays (caption + headers), the
    // list inside it becomes empty — the allowEmpty case, not ?broken=1.
    // Close the baseline check's kept tab so this check loads the emptied
    // board fresh (see closeKeptRunTabs).
    await growBoard(portal, 0)
    await closeKeptRunTabs(extension, origin)
    const { record, entry } = await runCheck(panel, doc.id)
    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')
    expect(record.state.failure).toBeUndefined()
    // No changes — and NOT a new baseline (the committed store kept its
    // fingerprint; the empty list simply added nothing).
    expect(entry.changeCount).toBe(0)
    expect(entry.baselineSavedCount).toBeUndefined()

    // The panel row: still a healthy watch (last check fresh, no pause).
    const row = panel.locator('.workflow-row', { hasText: doc.name })
    const watchStatus = row.locator('.watch-status')
    await expect(watchStatus.getByText(/^Last checked/)).toBeVisible({ timeout: 15_000 })
    await expect(row.locator('.paused-schedule')).toHaveCount(0)
  })
})
