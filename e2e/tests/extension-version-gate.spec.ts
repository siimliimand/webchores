import { writeFileSync } from 'node:fs'

import type { WorkflowDocument } from '@bwa/workflow-schema'
import type { BrowserContext, Page } from 'playwright'

import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import {
  E2E_DOMAIN,
  STORAGE_KEYS,
  fillPortalSignIn,
  openSidePanel,
  panelRequest,
  pollFor,
  readStorage,
  validateWorkflowAgainstSchema,
  type RunHistoryRecord,
  type WorkflowStoreMirror,
} from '../support/runner.js'

/**
 * The version gate on the REAL extension + fixture portal (add-ratings-and-
 * autonomy task 4.2, design decision 6 — "the gate runs at approval time on
 * the device"). The scenario, end to end through the side panel's UI:
 *
 * 1. Version 1 of the workflow pins the portal's October row (an assert on
 *    `role=cell[name=October 2026]`) and then fails HONESTLY on a missing
 *    element ("October archive" — the fixture page has no such text). The
 *    terminal `failed-and-notified` captures a saved test case on the device
 *    (origin 'failed-run', expecting the replay to succeed) — the reporting
 *    choke point's automatic capture, no user action.
 * 2. Version 2 "fixes" that failure but BREAKS the October row: its assert
 *    targets `role=cell[name=October 2027]`, which matches nothing. Importing
 *    it opens the approval screen, whose test-case section starts the gate —
 *    the device replays version 2 read-only through the real queue against
 *    the case — and the replay fails: the case shows FAIL with the per-case
 *    detail, and Approve stays disabled.
 * 3. Approving anyway is refused by the DEVICE, not just the button: the real
 *    `approve-version` handler answers the typed `version-gate-blocking`
 *    error ("…saved test cases still block version 2…") and the workflow's
 *    active version stays 1 — asserted in the panel's visible state (the
 *    row's v1 chip stays the only active one).
 * 4. Re-opening the approval screen shows the CACHED verdict (the (version,
 *    case) result cache — no second replay), retiring the case with a required
 *    reason unlocks approval, the retirement rides the version history
 *    ("Case retired … — <reason>"), and the approval then completes: version 2
 *    becomes the active one.
 */

test.describe('extension version gate', () => {
  test.setTimeout(180_000)

  /** The typed refusal the device answers when approval is attempted while a case blocks. */
  const GATE_BLOCKING_ERROR = 'saved test cases still block version 2'
  /** The reason typed into the retire confirm — recorded with the retirement (spec). */
  const RETIRE_REASON = 'site reorganised the October row — the old check is retired on purpose'

  /** One saved test case (structural mirror of lib/stores.ts TestCaseRecord). */
  interface TestCaseMirror {
    id: string
    workflowId: string
    runId: string
    version: number
    origin: 'failed-run' | 'needs-fix' | 'wrong'
    problem: string
    active: boolean
    retiredAt?: string
    retiredReason?: string
  }

  /** workflowId → the saved test cases, as chrome.storage.local keeps them (key pinned by use). */
  async function readTestCases(panel: Page): Promise<Record<string, TestCaseMirror[]>> {
    return (await readStorage<Record<string, TestCaseMirror[]>>(panel, 'testCases')) ?? {}
  }

  /**
   * Pre-authenticates the BROWSER PROFILE against this test's portal (the
   * download specs' idiom: the run's automation tab shares the profile, so its
   * session cookie rides along and `/statements` renders instead of
   * redirecting to the sign-in page).
   */
  async function signInPortal(context: BrowserContext, portalOrigin: string): Promise<void> {
    const page = await context.newPage()
    await page.goto(`${portalOrigin}/signin`)
    await fillPortalSignIn(page)
    await page.waitForURL('**/statements')
    await page.close()
  }

  /**
   * The workflow under test. Version 1: navigate to the statements table,
   * assert the October row (PASSES — this is the fact the case pins), then
   * assert an "October archive" section the fixture does not serve (FAILS —
   * the honest missing-element failure whose case is captured). Version 2:
   * the archive check is fixed (the table caption exists), but the October
   * assert is re-targeted at "October 2027", which matches nothing — the
   * version that breaks the October row. Both failing expects carry a short
   * explicit `timeoutMs` (the schema minimum is 1000) so the waits are quick
   * and the run length does not depend on the default per-step budget.
   */
  function gateWorkflowDoc(portalOrigin: string, version: 1 | 2): WorkflowDocument {
    const octoberRow = version === 1 ? 'October 2026' : 'October 2027'
    return {
      id: 'e2e_gate_october',
      schema: '1.0',
      version,
      name: 'October statement check',
      kind: 'fetch',
      permissions: { domains: [E2E_DOMAIN], writes: false },
      inputs: {},
      ...(version === 2 ? { changeNote: 'Fixes the archive check; re-targets the October row locator.' } : {}),
      steps: [
        {
          id: 'n1',
          type: 'navigate',
          url: `${portalOrigin}/statements`,
          expect: { textVisible: 'Month' },
        },
        {
          id: 's2',
          type: 'assert',
          target: { locators: [`role=cell[name=${octoberRow}]`, `text=${octoberRow}`] },
          expect: { textVisible: octoberRow, ...(version === 2 ? { timeoutMs: 2_000 } : {}) },
        },
        {
          id: 's3',
          type: 'assert',
          expect: {
            textVisible: version === 1 ? 'October archive' : 'Monthly statements',
            timeoutMs: 2_000,
          },
        },
      ],
    }
  }

  test('a version that breaks the October row fails the saved case and cannot be approved until the case is retired', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const workflowId = 'e2e_gate_october'
    await signInPortal(extension.context, origin)

    const panel = await openSidePanel(extension.context, extension.extensionId)

    // --- Version 1: import → approve (no cases yet — nothing blocks) ---
    const v1 = validateWorkflowAgainstSchema(gateWorkflowDoc(origin, 1))
    const v1File = test.info().outputPath('gate-v1.workflow.json')
    writeFileSync(v1File, JSON.stringify(v1, null, 2))
    await panel.getByLabel('Import workflow JSON').setInputFiles(v1File)

    const approvalScreen = panel.locator('section.approval')
    await expect(approvalScreen).toBeVisible()
    await expect(panel.getByRole('heading', { name: /Approve “October statement check” version 1/ })).toBeVisible()
    // The gate section is present with zero cases: approval is not blocked.
    const gate = panel.locator('section.version-gate')
    await expect(gate).toBeVisible()
    await expect(gate.getByText('No saved test cases for this workflow — nothing blocks this approval.')).toBeVisible()

    const approveButton = panel.getByRole('button', { name: 'Approve and grant access' })
    await approveButton.click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 15_000 })
    const approved = await pollFor<WorkflowStoreMirror>(
      'the version-1 approval record in storage',
      async () => (await readStorage<WorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
      (store) => store[workflowId]?.approvals?.['1'] !== undefined && store[workflowId]?.activeVersion === 1,
    )
    expect(approved[workflowId]?.activeVersion).toBe(1)

    // --- Run version 1 on demand: it fails honestly on the portal ---
    const row = panel.locator('.workflow-row', { hasText: 'October statement check' })
    await expect(row).toBeVisible()
    await row.getByRole('button', { name: 'Run now' }).click()
    const runForm = panel.locator('.on-demand-form')
    await expect(runForm).toBeVisible()
    await runForm.getByRole('button', { name: 'Fetch' }).click()
    // The reply arrives only after the FIRST step executed — poll, and poll
    // storage for the terminal state below (the runner spec's documented lag).
    await expect(panel.getByText('Run queued.')).toBeVisible({ timeout: 20_000 })

    // The run ends `failed-and-notified` at the archive check (s3) — the
    // October assert (s2) PASSED before it, so the case pins a flow that
    // matched the October row.
    const history = await pollFor<RunHistoryRecord[]>(
      'the failed version-1 history entry',
      async () => (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? [],
      (records) => records.some((r) => r.workflowId === workflowId && r.state.status === 'failed-and-notified'),
    )
    const failedRun = history.find((r) => r.workflowId === workflowId && r.state.status === 'failed-and-notified')
    if (failedRun === undefined) throw new Error('the poll matched a failed run that is no longer in history')
    expect(failedRun.state.failure?.stepId).toBe('s3')
    // The October step itself passed (matched a locator) — the pinned fact.
    expect(failedRun.state.log.find((entry) => entry.stepId === 's2')?.locatorMatched).toBeTruthy()

    // The device captured the failed run as a test case (task 3.2's automatic
    // half): origin 'failed-run', from version 1, still active.
    const savedCase = await pollFor<TestCaseMirror | undefined>(
      'the failed-run test case in storage',
      async () => (await readTestCases(panel))[workflowId]?.find((candidate) => candidate.runId === failedRun.runId),
      (found) => found !== undefined && found.active && found.origin === 'failed-run' && found.version === 1,
    )
    if (savedCase === undefined) throw new Error('the failed run was not captured as a test case')
    expect(savedCase.id).toBe(`${failedRun.runId}:failed-run`)

    // --- Version 2: import → the approval screen opens and the gate runs ---
    const v2 = validateWorkflowAgainstSchema(gateWorkflowDoc(origin, 2))
    const v2File = test.info().outputPath('gate-v2.workflow.json')
    writeFileSync(v2File, JSON.stringify(v2, null, 2))
    await panel.getByLabel('Import workflow JSON').setInputFiles(v2File)

    await expect(panel.getByRole('heading', { name: /Approve “October statement check” version 2/ })).toBeVisible()
    // The gate started exactly one replay (the active case), read-only.
    await expect(gate.getByText('Replaying 1 saved test case read-only.')).toBeVisible()
    const caseRow = gate.locator('.version-gate-case', { hasText: savedCase.id })
    await expect(caseRow).toBeVisible()
    await expect(caseRow).toContainText('from a failed run')

    // The replay of version 2 fails at the BROKEN October assert (s2), the
    // device caches the FAIL, and the section shows it with the detail.
    await expect(caseRow.locator('.chip')).toHaveClass(/gate-status--fail/, { timeout: 30_000 })
    await expect(caseRow.locator('.chip')).toHaveText('failed')
    await expect(caseRow.locator('.version-gate-detail')).toContainText('the replay did not succeed')
    await expect(caseRow.locator('.version-gate-detail')).toContainText('step "s2" failed')

    // Approve stays disabled while the case fails; the section names why.
    await expect(approveButton).toBeDisabled()
    await expect(gate.locator('.version-gate-blocked')).toHaveText('Approval unlocks when every saved case passes.')

    // Approving anyway is refused by the DEVICE (not only by the disabled
    // button): the real `approve-version` handler answers the typed
    // version-gate-blocking error — the same reply the approval screen would
    // render in its notice had the click been possible.
    const refusal = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'approve-version',
      workflowId,
      version: 2,
    })
    expect(refusal.ok).toBe(false)
    expect(refusal.error ?? '').toContain(GATE_BLOCKING_ERROR)

    // The panel's visible state still says version 1 is the active one.
    await panel.getByRole('button', { name: '← Back to workflows' }).click()
    const rowAgain = panel.locator('.workflow-row', { hasText: 'October statement check' })
    await expect(rowAgain.locator('.version-item', { hasText: 'v1' }).locator('.chip--active')).toBeVisible()
    await expect(rowAgain.locator('.version-item', { hasText: 'v2' }).locator('.chip--active')).toHaveCount(0)
    const storeAfterRefusal = await pollFor<WorkflowStoreMirror>(
      'the active version staying 1 after the refused approval',
      async () => (await readStorage<WorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
      (store) => store[workflowId]?.activeVersion === 1,
    )
    expect(storeAfterRefusal[workflowId]?.activeVersion).toBe(1)

    // --- Re-open the approval screen: the CACHED verdict, no new replay ---
    await rowAgain.getByRole('button', { name: 'Approve v2' }).click()
    await expect(panel.getByRole('heading', { name: /Approve “October statement check” version 2/ })).toBeVisible()
    // The (version, case) result cache answers: nothing was replayed again.
    await expect(gate.getByText(/already answered/)).toBeVisible()
    const cachedCaseRow = gate.locator('.version-gate-case', { hasText: savedCase.id })
    await expect(cachedCaseRow.locator('.chip')).toHaveClass(/gate-status--fail/)
    await expect(cachedCaseRow.locator('.version-gate-detail')).toContainText('step "s2" failed')
    await expect(approveButton).toBeDisabled()

    // --- Retire the case with a reason: approval unlocks ---
    await cachedCaseRow.getByRole('button', { name: 'Retire this case' }).click()
    const retireConfirm = cachedCaseRow.locator('.version-gate-retire-confirm')
    await expect(retireConfirm).toBeVisible()
    await retireConfirm.getByPlaceholder('Why? (required — recorded with the retirement)').fill(RETIRE_REASON)
    await retireConfirm.getByRole('button', { name: 'Retire case' }).click()

    // The retired case leaves the gate list; with no active case left, the
    // section says nothing blocks and Approve unlocks.
    await expect(gate.getByText('No saved test cases for this workflow — nothing blocks this approval.')).toBeVisible()
    await expect(approveButton).toBeEnabled()
    // The retirement is RECORDED on the case with the typed reason (spec).
    const retired = await pollFor<TestCaseMirror | undefined>(
      'the recorded retirement in the case store',
      async () => (await readTestCases(panel))[workflowId]?.find((candidate) => candidate.id === savedCase.id),
      (found) => found !== undefined && !found.active && found.retiredReason === RETIRE_REASON,
    )
    expect(retired?.retiredAt).toBeDefined()

    // --- The unlocked approval completes: version 2 becomes active ---
    await approveButton.click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 15_000 })
    const approvedV2 = await pollFor<WorkflowStoreMirror>(
      'the version-2 approval record in storage',
      async () => (await readStorage<WorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
      (store) => store[workflowId]?.approvals?.['2'] !== undefined && store[workflowId]?.activeVersion === 2,
    )
    expect(approvedV2[workflowId]?.activeVersion).toBe(2)
    await expect(rowAgain.locator('.version-item', { hasText: 'v2' }).locator('.chip--active')).toBeVisible()

    // --- The history reflects the retirement AND the failed replay ---
    await rowAgain.getByRole('button', { name: 'History' }).click()
    const historyScreen = panel.locator('section.history')
    await expect(historyScreen).toBeVisible()
    await expect(historyScreen.getByRole('heading', { name: 'Autonomy & ratings' })).toBeVisible()
    const historyRows = historyScreen.locator('.autonomy-history-row')
    await expect(historyRows.filter({ hasText: 'Replay failed' })).toContainText('Version 2 replay')
    await expect(historyRows.filter({ hasText: 'Case retired' })).toContainText(RETIRE_REASON)
  })
})
