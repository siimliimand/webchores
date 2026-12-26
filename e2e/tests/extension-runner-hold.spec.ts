import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { launchWithExtension, portalUrl, resolveRunnerExtensionPath } from '../support/harness.js'
import {
  STORAGE_KEYS,
  approveViaBackground,
  captchaWorkflowDoc,
  importViaBackground,
  openPanelPage,
  openSidePanel,
  panelRequest,
  pollFor,
  readBadgeText,
  readBadgeTitle,
  readStorage,
  restartWorkflowDoc,
  slowWorkflowDoc,
  validateWorkflowAgainstSchema,
  type QueueEntryMirror,
  type RunHistoryRecord,
} from '../support/runner.js'

/**
 * The kill switch and the restart-recovery half of the runner host
 * (delta-spec: "Stop button" behaviour and "Queued run survives Chrome
 * restart"). Documents are seeded through the background's REAL protocol
 * handlers (import → approve) — the panel UI flow is pinned by the
 * golden-path spec; these specs focus on the queue, the hold and recovery.
 */
test.describe('extension runner: hold and restart', () => {
  test.setTimeout(120_000)

  test('kill switch: active run stopped-by-user, queued run held, released run starts', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const docA = validateWorkflowAgainstSchema(slowWorkflowDoc(origin))
    const docB = validateWorkflowAgainstSchema(captchaWorkflowDoc(origin))

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importViaBackground(panel, docA)
    await importViaBackground(panel, docB)
    await approveViaBackground(panel, docA.id, 1)
    await approveViaBackground(panel, docB.id, 1)

    // Enqueue A: it starts (navigate passes, then the never-true wait_for
    // keeps the run ACTIVE for ~45s — enough time to hold mid-flight).
    const acceptedA = await panelRequest<{
      ok: boolean
      runId?: string
      error?: string
    }>(panel, { type: 'run-on-demand', workflowId: docA.id })
    expect(acceptedA.ok, JSON.stringify(acceptedA)).toBe(true)

    await pollFor(
      'workflow A occupying the active slot',
      async () => await readStorage<{ runId: string; workflowId: string; status: string } | null>(panel, STORAGE_KEYS.activeRun),
      (active) => active !== null && active !== undefined && active.workflowId === docA.id && active.status === 'running',
    )

    // Enqueue B while A runs: B queues behind the active run.
    const acceptedB = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId: docB.id,
    })
    expect(acceptedB.ok, JSON.stringify(acceptedB)).toBe(true)
    const queued = await pollFor<QueueEntryMirror[]>(
      'workflow B in the queue',
      async () => (await readStorage<{ pending: QueueEntryMirror[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? [],
      (entries) => entries.some((entry) => entry.workflowId === docB.id),
    )
    expect(queued).toHaveLength(1)

    // Engage the hold through the PANEL (the user action under test).
    await openPanelPage(panel, 'Activity')
    await panel.getByRole('button', { name: 'Stop everything' }).click()

    // A ends `stopped-by-user`.
    const historyA = await pollFor<RunHistoryRecord[]>(
      'A stopped-by-user in history',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.workflowId === docA.id && r.state.status === 'stopped-by-user'),
    )
    expect(historyA.find((r) => r.workflowId === docA.id)?.state.status).toBe('stopped-by-user')
    // The slot is freed (persisted as an explicit JSON null), a moment after
    // the history record: the run's tab is closed in between.
    await expect.poll(() => readStorage(panel, STORAGE_KEYS.activeRun)).toBeNull()

    // Badge: hold = needs-attention, "Runs are on hold" (recomputeBadge runs
    // async after the stop — poll).
    await pollFor<string>(
      'the hold badge title',
      () => readBadgeTitle(extension.context),
      (title) => title === 'Runs are on hold',
    )
    const badgeText = await readBadgeText(extension.context)
    expect(badgeText).toBe('!')
    // The banner (role=alert) announces the hold; the click notice says the
    // same, so scope to the banner to keep the locator strict.
    await expect(panel.getByRole('alert')).toContainText('Everything is stopped.')

    // B stays queued while held: still there, never started.
    await expect
      .poll(async () => (await readStorage<{ pending: QueueEntryMirror[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? [])
      .toEqual(expect.arrayContaining([expect.objectContaining({ workflowId: docB.id })]))

    // Release the hold through the PANEL.
    await panel.getByRole('button', { name: 'Resume' }).click()

    // B starts (leaves the queue) and runs to its recorded end state. On the
    // fixture captcha page the interpreter's probe ALWAYS matches, so the
    // run pauses as `ask-human` — the correct v1 behaviour (never solve a
    // captcha) and the documented deviation from "terminal state" here.
    const historyB = await pollFor<RunHistoryRecord[]>(
      'B leaving the queue and recording its run',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.workflowId === docB.id),
    )
    expect(historyB.find((r) => r.workflowId === docB.id)?.state.status).toBe('ask-human')
    expect((await readStorage<{ pending: QueueEntryMirror[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? []).toEqual([])
    // The hold is gone; the captcha pause is a needs-attention wait.
    expect(await readStorage(panel, STORAGE_KEYS.killSwitch)).toBeUndefined()
    await pollFor<string>(
      'the captcha-wait badge title',
      () => readBadgeTitle(extension.context),
      (title) => title === 'A run needs your answer',
    )
  })

  test('queue survives restart: held entry persists across a full context relaunch', async ({ portal }) => {
    const origin = portalUrl(portal)
    const docC = validateWorkflowAgainstSchema(restartWorkflowDoc(origin))

    // A FIXED profile dir so the second launch sees the first launch's storage.
    const userDataDir = test.info().outputPath('profile')
    const extensionPath = resolveRunnerExtensionPath()
    const first = await launchWithExtension(extensionPath, { userDataDir })
    // This test bypasses the runnerExtension fixture (it needs the fixed
    // profile dir), so it seeds the onboarding marker itself — the guide
    // must not cover the panel (seed once; the profile persists it across
    // the relaunch below).
    await seedOnboardingSeen(first)

    const panel = await openSidePanel(first.context, first.extensionId)
    await importViaBackground(panel, docC)
    await approveViaBackground(panel, docC.id, 1)

    // Engage the hold FIRST, then run on demand: the entry is enqueued but
    // must NOT start.
    await panelRequest(panel, { type: 'engage-kill-switch' })
    const accepted = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId: docC.id,
    })
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true)

    await pollFor<QueueEntryMirror[]>(
      'the held queue entry',
      async () => (await readStorage<{ pending: QueueEntryMirror[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? [],
      (entries) => entries.length === 1 && entries[0]?.workflowId === docC.id,
    )
    // The slot never filled (the key may not exist yet — no run started).
    expect((await readStorage(panel, STORAGE_KEYS.activeRun)) ?? null).toBeNull()
    // Nothing started: no portal tab was opened.
    expect(first.context.pages().filter((page) => page.url().startsWith(origin))).toEqual([])

    // Close the whole browser (profile, service worker, everything).
    await first.context.close()

    // Relaunch the SAME profile with the SAME extension build.
    const relaunched = await launchWithExtension(extensionPath, { userDataDir })
    try {
      const panel2 = await openSidePanel(relaunched.context, relaunched.extensionId)

      // The queued entry survived the restart (read via the NEW context).
      const survived = await pollFor<QueueEntryMirror[]>(
        'the queue entry after the restart',
        async () => (await readStorage<{ pending: QueueEntryMirror[] }>(panel2, STORAGE_KEYS.runQueue))?.pending ?? [],
        (entries) => entries.length === 1 && entries[0]?.workflowId === docC.id,
      )
      expect(survived[0]?.workflowId).toBe(docC.id)
      expect(await readStorage(panel2, STORAGE_KEYS.killSwitch)).not.toBeUndefined()

      // Release the hold through the relaunched panel: the run starts and
      // completes.
      await expect(panel2.getByRole('alert')).toContainText('Everything is stopped.')
      await panel2.getByRole('button', { name: 'Resume' }).click()

      const history = await pollFor<RunHistoryRecord[]>(
        'the run to succeed after the restart',
        async () => (await readStorage<RunHistoryRecord[]>(panel2, STORAGE_KEYS.runHistory)) ?? [],
        (records) => records.some((r) => r.workflowId === docC.id && r.state.status === 'succeeded'),
      )
      expect(history.at(-1)?.state.status).toBe('succeeded')
      expect((await readStorage<{ pending: QueueEntryMirror[] }>(panel2, STORAGE_KEYS.runQueue))?.pending ?? []).toEqual([])

      // The panel shows the last run.
      const row = panel2.locator('.workflow-row', { hasText: 'Restart survivor' })
      await expect(row.locator('.last-run')).toContainText('Succeeded', { timeout: 10_000 })
    } finally {
      await relaunched.context.close()
    }
  })
})
