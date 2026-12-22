import { readFileSync, writeFileSync } from 'node:fs'

import { renderWorkflow } from '@bwa/workflow-schema'

import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import {
  STORAGE_KEYS,
  goldenWorkflowDoc,
  openPanelPage,
  openSidePanel,
  panelRequest,
  pollFor,
  readBadgeText,
  readStorage,
  validateWorkflowAgainstSchema,
  type OutboxEntryMirror,
  type RunHistoryRecord,
  type WorkflowStoreMirror,
} from '../support/runner.js'

/**
 * The extension runner host, end to end in a real headless Chromium with the
 * REAL apps/extension build (e2e auto-grant variant — see e2e/README.md for
 * why the permission prompt is shimmed). The side panel is exercised as a
 * TAB (`chrome-extension://<id>/sidepanel.html`); the workflow documents are
 * built in-test against schema v1 and validated with the one validator.
 */

test.describe('extension runner', () => {
  test.setTimeout(120_000)

  test('app shell: service worker alive, panel renders idle state, import and sample-save offered', async ({
    runnerExtension: extension,
  }) => {
    // Service worker alive.
    const runtimeId = await extension.background.evaluate(() => chrome.runtime.id)
    expect(runtimeId).toBe(extension.extensionId)

    // The side panel tested as a TAB.
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await expect(panel.getByRole('heading', { name: 'WebChores' })).toBeVisible()

    // The badge strip needs the first status snapshot.
    const badge = panel.locator('.badge-chip')
    await expect(badge).toHaveClass(/badge-chip--idle/)
    await expect(badge).toContainText('Idle')

    // No workflow yet: one thing to do.
    await expect(panel.getByRole('button', { name: 'New workflow' })).toBeVisible()

    // The file-import control is always offered (add-store-thin-build task
    // 1.3 — no dev flag anymore; import is the authoring path).
    await openPanelPage(panel, 'Workflow files')
    const importInput = panel.getByLabel('Import workflow JSON')
    await expect(importInput).toBeEnabled()

    // The sample-save affordance (task 1.2): the bundled sample reaches
    // Downloads through an explicit click, never auto-loads.
    await expect(panel.getByRole('button', { name: 'Save the sample workflow file' })).toBeEnabled()
  })

  test('golden path: import → approve → run on demand → succeeded, then duplicate skipped', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const doc = validateWorkflowAgainstSchema(goldenWorkflowDoc(origin))

    const panel = await openSidePanel(extension.context, extension.extensionId)

    // Import through the file control: write the doc to a temp JSON file.
    const workflowFile = test.info().outputPath('golden-path.workflow.json')
    writeFileSync(workflowFile, JSON.stringify(doc, null, 2))
    await openPanelPage(panel, 'Workflow files')
    await panel.getByLabel('Import workflow JSON').setInputFiles(workflowFile)

    // A successful import opens the approval screen built by renderWorkflow.
    const approvalScreen = panel.locator('section.approval')
    await expect(approvalScreen).toBeVisible()
    const rendered = renderWorkflow(doc)
    await expect(panel.getByRole('heading', { name: /Approve “Golden path workflow” version 1/ })).toBeVisible()
    await expect(panel.locator('.approval-summary')).toHaveText(rendered.summary)
    // A step sentence ("Open … and wait until "Sign in" is visible.")
    await expect(panel.locator('.steps li').first()).toHaveText(rendered.steps[0] ?? '')
    // The sites line.
    await expect(panel.locator('.sites li').first()).toHaveText('portal.e2e.test')
    // The access line, and NO downloads line (the doc has no download steps).
    await expect(panel.getByText('This will request access to portal.e2e.test.')).toBeVisible()
    await expect(panel.getByText('It will also ask for permission to manage downloads.')).toHaveCount(0)

    // Approve: the e2e auto-grant resolves the permission request; the real
    // flow records the approval, activates the version and schedules it.
    await panel.getByRole('button', { name: 'Approve and grant access' }).click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 10_000 })

    // The stored record shows the approved, active version.
    const workflows = await pollFor<WorkflowStoreMirror>(
      'the approval record in storage',
      async () => (await readStorage<WorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
      (store) => store['e2e_golden_path']?.approvals?.['1'] !== undefined && store['e2e_golden_path']?.activeVersion === 1,
    )
    expect(workflows['e2e_golden_path']?.activeVersion).toBe(1)

    // Back on the status view, the card says how it runs and offers Run now.
    const row = panel.locator('.workflow-row', { hasText: 'Golden path workflow' })
    await expect(row).toBeVisible()
    // The document has no schedule: it never starts by itself, and the card does not claim it.
    await expect(row.locator('.workflow-state')).toHaveText('Runs when you start it')
    await expect(row.locator('[data-schedule]')).toHaveCount(0)
    await expect(row.getByRole('button', { name: 'Run now' })).toBeEnabled()

    // Export (add-store-thin-build task 1.3): the export control lists the
    // workflow at its ACTIVE version; clicking downloads the stored
    // document as <workflow-id>.v<n>.json, and the file carries the
    // document verbatim (the portable-file round-trip's UI half).
    await openPanelPage(panel, 'Workflow files')
    const exportButton = panel.getByRole('button', { name: 'Export “Golden path workflow” v1' })
    await expect(exportButton).toBeVisible()
    const downloadPromise = panel.waitForEvent('download')
    await exportButton.click()
    const download = await downloadPromise
    expect(download.suggestedFilename()).toBe('e2e_golden_path.v1.json')
    const exportedText = readFileSync(await download.path(), 'utf8')
    expect(JSON.parse(exportedText)).toEqual(doc)
    // And the file round-trips through the real import handler (spec:
    // "Export and import round-trip") — validation passes and the same
    // version is re-stored as a draft on top of the approved one.
    const reimport = await panelRequest<{ ok: boolean; version?: number; errors?: string[] }>(panel, {
      type: 'import-workflow',
      doc: JSON.parse(exportedText),
    })
    expect(reimport.ok, JSON.stringify(reimport)).toBe(true)
    expect(reimport.version).toBe(1)
    await openPanelPage(panel, 'Workflows')

    // Run on demand. NOTE (group-4 design): the run-on-demand reply only
    // arrives after the FIRST STEP executed (the handler awaits
    // maybeStartNext → startRun), so the notice can lag the queue by a
    // moment — poll for it, and poll storage for the real state below.
    // "Run now" opens the on-demand form (harden-run-correctness 3.4) — the
    // golden doc declares one input, prefilled with next occurrence's value;
    // the resolved key has not succeeded yet, so plain "Fetch" runs it.
    await row.getByRole('button', { name: 'Run now' }).click()
    const runForm = panel.locator('.on-demand-form')
    await expect(runForm).toBeVisible()
    await expect(runForm.locator('.notice')).toHaveCount(0)
    await runForm.getByRole('button', { name: 'Fetch' }).click()

    // The run reaches `succeeded`: automation tab on the portal sign-in page.
    const runTab = await pollFor(
      'an automation tab on the portal sign-in page',
      async () =>
        extension.context.pages().find((page) => page.url().startsWith(`${origin}/signin`)) ?? null,
      (found) => found !== null,
    )
    expect(runTab).not.toBeNull()
    // NOT one of the user's tabs: the run opened its own page in the
    // automation window (the panel tab is the only other extension-external page).
    const userPages = extension.context.pages().filter((page) => page !== runTab)
    for (const page of userPages) {
      expect(page.url()).not.toContain(origin)
    }

    await pollFor(
      'a succeeded history entry',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (history) => history.some((r) => r.workflowId === doc.id && r.state.status === 'succeeded'),
    )

    // The content script resolved the assert step's locators: the run's log
    // in storage names the matched locator.
    const history = (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []
    const succeeded = history.find((r) => r.workflowId === doc.id && r.state.status === 'succeeded')
    const matched = succeeded?.state.log.find((entry) => entry.stepId === 's2')?.locatorMatched
    expect(matched, `run log: ${JSON.stringify(succeeded?.state.log)}`).toBeTruthy()

    // Outbox has the result; queue is empty; badge back to idle.
    const outbox = await readStorage<OutboxEntryMirror[]>(panel, STORAGE_KEYS.resultOutbox)
    expect(outbox?.some((entry) => entry.runId === succeeded?.runId && entry.summary.status === 'succeeded')).toBe(true)
    // The queue store keeps its (empty) pending array — no run left queued.
    expect((await readStorage<{ pending: unknown[] }>(panel, STORAGE_KEYS.runQueue))?.pending ?? []).toEqual([])
    // recomputeBadge runs last inside finalizeTerminal — poll for the idle badge.
    await pollFor<string>(
      'the toolbar badge returning to idle',
      () => readBadgeText(extension.context),
      (text) => text === '',
    )

    // The finished run closed the tab it opened.
    await pollFor(
      'the run tab closing after the run',
      async () => extension.context.pages().filter((page) => page.url().startsWith(`${origin}/`)).length,
      (count) => count === 0,
    )

    // The panel shows the last run for the workflow.
    await expect(row.locator('.last-run')).toContainText('Succeeded', { timeout: 10_000 })

    // --- Idempotency: a second run of the same month is a duplicate. ---
    // "Run now" now opens the form; because the key `golden:<month>` already
    // succeeded, the dictated prompt must appear BEFORE anything runs
    // (harden-run-correctness 3.4: a deliberate re-run is confirmed, never
    // silent). Declining (Cancel) runs nothing and records nothing.
    await row.getByRole('button', { name: 'Run now' }).click()
    const rerunForm = panel.locator('.on-demand-form')
    await expect(rerunForm).toBeVisible()
    await expect(rerunForm.getByText(/Already fetched on .* Fetch again\?/)).toBeVisible()
    await rerunForm.getByRole('button', { name: 'Cancel' }).click()
    await expect(rerunForm).not.toBeVisible()
    const historyAfterDecline = await pollFor(
      'no new entry after declining the re-run',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.filter((r) => r.workflowId === doc.id).length === 1,
    )
    expect(historyAfterDecline.filter((r) => r.workflowId === doc.id)).toHaveLength(1)

    // The device-level guard stays authoritative for paths that bypass the
    // form (a replayed protocol message): an on-demand run queued WITHOUT
    // the confirmed rerun ends skipped-duplicate at the precheck.
    const duplicateReply = await panelRequest<{ type: string; ok: boolean }>(panel, {
      type: 'run-on-demand',
      workflowId: doc.id,
    })
    expect(duplicateReply.ok).toBe(true)
    const historyAfterDuplicate = await pollFor(
      'a skipped-duplicate history entry',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.workflowId === doc.id && r.state.status === 'skipped-duplicate'),
    )
    expect(
      historyAfterDuplicate.filter((r) => r.workflowId === doc.id && r.state.status === 'skipped-duplicate'),
    ).toHaveLength(1)
    // No new automation tab was opened for the duplicate.
    const portalTabs = extension.context.pages().filter((page) => page.url().startsWith(`${origin}/`))
    expect(portalTabs).toHaveLength(0)
  })
})