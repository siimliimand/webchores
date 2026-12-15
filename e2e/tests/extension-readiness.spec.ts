import { expect, test } from '../support/fixtures.js'
import { getBackground, portalUrl } from '../support/harness.js'
import {
  E2E_DOMAIN,
  STORAGE_KEYS,
  approveViaBackground,
  fillPortalSignIn,
  importViaBackground,
  openPanelPage,
  openRecordForm,
  openSidePanel,
  openWorkflowPage,
  panelRequest,
  pollFor,
  readBadgeTitle,
  readStorage,
  validateWorkflowAgainstSchema,
} from '../support/runner.js'
import type { BrowserContext, Page } from 'playwright'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'

/**
 * The readiness gate + the standing answers, end to end in a real headless
 * Chromium with the REAL apps/extension build (e2e auto-grant variant —
 * tasks 4.1–4.3 and the run-time half of task group 2 of
 * add-readiness-check).
 *
 * THREE tests, each with its own extension context and portal instance:
 *
 * 1. THE TAUGHT PATH (teaching-loop spec, "The readiness gate applies to
 *    taught workflows"): record select+Search on the fixture portal, mark
 *    the month as the changing input, create the draft — the approval
 *    screen opens GATED (recording origin, nothing proven: the report
 *    renders and the approve button does not) — then inside the readiness
 *    view: pick the item step, answer the two standing questions (saving
 *    them as version 2, which starts with no evidence), run the self-test
 *    (replay with the recorded values → stored pass), run TWO trial months
 *    and confirm each via the "Is this the right result?" card, watch the
 *    gate flip to ready, and approve v2 — the schedule-carrying approval
 *    the gate withheld before.
 *
 * 2. MONTH NOT LISTED (workflow-interpreter spec, "Month not listed yet"):
 *    a hand-imported document whose item download step scopes itself to the
 *    requested month's row with `nothingFound: "succeed_empty"` — running
 *    it for a month the portal does not list ends the run SUCCEEDED with
 *    the pinned "Nothing to fetch this time" note, `outcome:
 *    "nothing-found"` on the step, NO file and NO idempotency record — so
 *    the very next run FOR THE SAME month key can still fetch it (the
 *    second half of the scenario, proved by fetching that month).
 *
 * 3. SEVERAL MATCHES, ASK (workflow-interpreter spec, "Several matches,
 *    ask"): an item click whose locator answers three links pauses as
 *    `ask-human` with the question naming the count and the automation
 *    window ("Pick the right one … then press Continue"); the badge and
 *    the panel's pending-questions card carry it. The run keeps its tab —
 *    the panel has no answer control yet (StatusSections says so), so the
 *    PAUSE is the scenario's recorded end here.
 */

/* ------------------------------------------------------------------ */
/* Structural mirrors (the runner.ts shapes + this change's additions)  */
/* ------------------------------------------------------------------ */

/** The run-log entry slice the routing assertions read (interpreter StepLogEntry). */
interface ItemStepLogMirror {
  stepId: string
  status: 'passed' | 'failed' | 'warned' | 'skipped'
  /** Set ONLY on the item step's `succeed_empty` pass (machine.ts). */
  outcome?: 'nothing-found'
  /** Notes ride here: the pinned "Nothing to fetch this time" note. */
  warnings?: string[]
  checkResults?: Array<{ check: string; passed: boolean; expected?: string }>
}

/** RunHistoryRecord with the additive fields the cases scenarios read. */
interface CasesRunRecord {
  runId: string
  workflowId: string
  state: {
    status: string
    runId: string
    workflowId: string
    log: ItemStepLogMirror[]
    resolvedInputs: Record<string, string>
    failure?: { code: string; stepId?: string; message: string }
    waiting?: { reason: string; stepId: string; sinceIso: string; message?: string; severalAsk?: true }
    /** Host contract: true = DO NOT record the idempotency key. */
    nothingFound?: boolean
  }
  recordedAt: string
}

/** lib/stores TrialRunRecord, as persisted under the version's evidence. */
interface TrialRecordMirror {
  runId: string
  inputs: Record<string, string>
  succeeded: boolean
  confirmation: 'confirmed' | 'rejected' | null
  file?: { filename: string; sizeBytes: number }
  extractedFirst?: Record<string, string>
}

/** The self-test report slice the assertions read (lib/stores SelfTestReport). */
interface SelfTestReportMirror {
  passed: boolean
  runStatus?: string
  firstFailure?: { stepId: string; stepLabel: string; check: string; detail: string }
}

/** The workflow store with the per-version evidence slices the tests read. */
interface ReadinessWorkflowStoreMirror {
  [workflowId: string]: {
    name?: string
    /** add-readiness-check decision 6: fixed by the FIRST version. */
    origin?: string
    activeVersion?: number
    approvals?: Record<string, unknown>
    versions: Record<
      string,
      {
        doc?: WorkflowDocument
        evidence?: {
          selfTest?: SelfTestReportMirror
          trials?: TrialRecordMirror[]
          noOtherItems?: { at: string }
        }
      }
    >
  }
}

/** RecorderSessionState, narrowed to the live session's step types. */
interface RecorderSessionMirror {
  workflowId: string
  name: string
  status: string
  steps: Array<{ id?: string; type?: string; value?: string }>
}

/** RecordingDocument, narrowed to the slices the taught-path test reads. */
interface RecordingDocMirror {
  id?: string
  workflowId?: string
  name?: string
  inputs: Record<string, { type?: string }>
  steps: Array<{
    id?: string
    type?: string
    value?: string
    capture?: { url?: string; valueInput?: string; a11y?: { role?: string; name?: string } }
    target?: { locators?: string[] }
  }>
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                       */
/* ------------------------------------------------------------------ */

async function readWorkflowStore(panel: Page): Promise<ReadinessWorkflowStoreMirror> {
  return (await readStorage<ReadinessWorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {}
}

/** The run-history records of one workflow, oldest storage order kept. */
async function readRuns(panel: Page, workflowId: string): Promise<CasesRunRecord[]> {
  const history = (await readStorage<CasesRunRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []
  return history.filter((record) => record.workflowId === workflowId)
}

async function readRecorderSession(panel: Page): Promise<RecorderSessionMirror | null> {
  return (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null
}

async function readRecordings(panel: Page): Promise<Record<string, RecordingDocMirror>> {
  return (await readStorage<Record<string, RecordingDocMirror>>(panel, 'recordings')) ?? {}
}

/**
 * Pre-authenticates the BROWSER PROFILE (the downloads-spec pattern): the
 * runs' automation tabs share the context's session cookie, so the flows
 * below never need a sign-in preamble — important for the taught path,
 * whose recording was made signed-in and therefore drafts no sign-in check.
 */
async function signInForRunTabs(context: BrowserContext, origin: string): Promise<void> {
  const page = await context.newPage()
  await page.goto(`${origin}/signin`)
  await fillPortalSignIn(page)
  await page.waitForURL('**/statements')
  await page.close()
}

/**
 * Starts a recording through the panel UI (the recorder spec's flow): the
 * recorder's start() captures the ACTIVE tab of the focused window, so the
 * portal tab is brought to front before the Record click.
 */
async function startRecording(panel: Page, portalPage: Page, name: string): Promise<void> {
  await portalPage.bringToFront()
  await openRecordForm(panel)
  await panel.getByLabel('Site to record on').fill('portal.e2e.test')
  await panel.getByLabel('Workflow name').fill(name)
  await panel.getByRole('button', { name: 'Record' }).click()
  // Live card in the panel (the panel's poll may lag in a background tab).
  await expect(panel.locator('.recorder-live')).toBeVisible({ timeout: 20_000 })
  await pollFor<RecorderSessionMirror | null>(
    'the persisted recorder session',
    () => readRecorderSession(panel),
    (live) => live !== null && live.status === 'recording',
  )
}

/** Stops the recording and returns the lineage id the one saved recording carries. */
async function stopRecording(panel: Page): Promise<string> {
  await panel.getByRole('button', { name: 'Stop' }).click()
  await expect(panel.getByText('Recording saved.')).toBeVisible({ timeout: 20_000 })
  await pollFor<RecorderSessionMirror | null>(
    'the recorder session clearing after Stop',
    () => readRecorderSession(panel),
    (live) => live === null,
  )
  const recordings = await pollFor<Record<string, RecordingDocMirror>>(
    'the saved recording',
    () => readRecordings(panel),
    (store) => Object.keys(store).length === 1,
  )
  const [workflowId] = Object.keys(recordings)
  expect(workflowId, 'one recording keyed by its workflow lineage').toBeTruthy()
  return workflowId as string
}

/** One chrome.downloads entry as read back in the service worker (the downloads-spec mirror). */
interface DownloadItemMirror {
  id: number
  filename?: string
  mime?: string
  state?: string
  totalBytes?: number
}

/** Everything Chrome itself recorded downloading, in the CURRENT worker. */
async function searchDownloads(context: BrowserContext): Promise<DownloadItemMirror[]> {
  const worker = await getBackground(context)
  return worker.evaluate(async () => {
    const items = await chrome.downloads.search({})
    return items.map((item) => ({
      id: item.id,
      filename: item.filename,
      mime: item.mimeType,
      state: item.state,
      totalBytes: item.totalBytes,
    }))
  })
}

test.describe('extension readiness', () => {
  test.setTimeout(300_000)

  /**
   * The taught path, panel-flow all the way: the gate hides the schedule
   * until the checklist passes, and the checklist passes through REAL runs
   * (the self-test replay + two trial months, each confirmed by hand).
   */
  test('record → draft → standing answers → self-test → two confirmed trials → schedule offered', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await signInForRunTabs(extension.context, origin)

    /* ------------------------------------------------------------ */
    /* RECORD: entry navigation (the capture's navigate stand-in),   */
    /* the month select and the Search click — the smallest flow     */
    /* whose draft has a click step to name as `cases.item`.         */
    /* ------------------------------------------------------------ */
    const portalPage = await extension.context.newPage()
    await portalPage.goto(origin) // signed in → lands on /statements
    await expect(portalPage).toHaveURL(/\/statements$/)

    await startRecording(panel, portalPage, 'Monthly statement')

    // Fresh document load = deterministic injection point for the
    // just-registered capture scripts (the recorder spec's file header).
    await portalPage.goto(`${origin}/statements`)
    const MONTH = '2026-03' // an ISO month → mask type 'month' (recorder/mask.ts)
    await portalPage.selectOption('#month-filter', MONTH)
    await portalPage.click('#search-button')
    await pollFor<RecorderSessionMirror | null>(
      'the captured select and click steps',
      () => readRecorderSession(panel),
      (session) =>
        session !== null &&
        session.steps.some((step) => step.type === 'select') &&
        session.steps.some((step) => step.type === 'click'),
      30_000,
    )

    const workflowId = await stopRecording(panel)
    await portalPage.close()

    /* ------------------------------------------------------------ */
    /* MARK the select's masked value as the changing input. The      */
    /* mark name is the masker's own placeholder name (v1): a whole   */
    /* {{v1}} marked under ITS OWN name stays the placeholder in the  */
    /* draft (recorder/draft.ts inlineValue), which is what makes the */
    /* trial months real other-item runs instead of replays.          */
    /* ------------------------------------------------------------ */
    const recorded = (await readRecordings(panel))[workflowId]
    const selectStep = recorded?.steps.find((step) => step.type === 'select')
    const marked = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'recorder-update-step',
      workflowId,
      stepId: selectStep?.id,
      update: { markInput: { name: 'v1', type: 'month' } },
    })
    expect(marked?.ok, JSON.stringify(marked)).toBe(true)

    /* ------------------------------------------------------------ */
    /* CREATE DRAFT: origin 'recording' (decision 6, fixed by v1);    */
    /* the select stays the {{v1}} placeholder with the captured      */
    /* value as the input's default.                                  */
    /* ------------------------------------------------------------ */
    const recordingRow = panel.locator('.recording-row', { hasText: 'Monthly statement' })
    await expect(recordingRow).toBeVisible({ timeout: 20_000 })
    await recordingRow.getByRole('button', { name: 'Create draft' }).click()
    await expect(recordingRow.getByText('Draft version created', { exact: false })).toBeVisible({
      timeout: 20_000,
    })

    const drafted = await pollFor<ReadinessWorkflowStoreMirror>(
      'the draft version in the workflow store',
      () => readWorkflowStore(panel),
      (store) => store[workflowId]?.versions?.['1']?.doc !== undefined,
    )
    expect(drafted[workflowId]?.origin, 'the draft route marks the origin').toBe('recording')
    const v1Doc = drafted[workflowId]?.versions?.['1']?.doc
    expect(v1Doc?.inputs?.v1).toEqual({ type: 'month', default: MONTH })
    const v1Select = v1Doc?.steps.find((step) => step.type === 'select')
    expect(v1Select?.value).toBe('{{v1}}')
    // No download step in the recording → `cases.item` is NOT pre-filled:
    // the readiness view asks for it (its item picker).
    expect(v1Doc?.cases).toBeUndefined()

    /* ------------------------------------------------------------ */
    /* THE GATE on the approval screen (teaching-loop spec "Recorded  */
    /* workflow not ready"): the report shows, the schedule-carrying  */
    /* approve button does not.                                       */
    /* ------------------------------------------------------------ */
    await openPanelPage(panel, 'Workflows')
    const workflowRow = panel.locator('section[aria-label="Workflows"] .workflow-row', {
      hasText: 'Monthly statement',
    })
    await expect(workflowRow).toBeVisible({ timeout: 20_000 })
    await workflowRow.getByRole('button', { name: 'Review', exact: true }).click()
    const approvalScreen = panel.locator('section.approval')
    await expect(approvalScreen).toBeVisible({ timeout: 20_000 })
    await expect(
      approvalScreen.getByText('You can approve this workflow once it has passed these checks.'),
    ).toBeVisible()
    // The report renders inline; the two standing questions are among the
    // items still missing.
    await expect(
      approvalScreen.locator('.readiness-gate li[data-readiness-id="empty-case-answered"]'),
    ).toBeVisible()
    await expect(
      approvalScreen.locator('.readiness-gate li[data-readiness-id="several-case-answered"]'),
    ).toBeVisible()
    await expect(panel.getByRole('button', { name: 'Approve and grant access' })).toHaveCount(0)

    /* ------------------------------------------------------------ */
    /* THE READINESS VIEW: answer the standing questions there (the   */
    /* gate's fix path).                                              */
    /* ------------------------------------------------------------ */
    await approvalScreen.getByRole('button', { name: 'Go through the checks' }).click()
    const readiness = panel.locator('section.readiness')
    await expect(readiness).toBeVisible({ timeout: 20_000 })
    await expect(readiness.locator('.approval-title')).toContainText('version 1')
    await expect(readiness.getByText('every item below must pass', { exact: false })).toBeVisible()

    // The item picker: a recorded draft has no download step, so the view
    // asks which step picks the item — it renders under BOTH item-dependent
    // report rows (inputs-named and results-defined share the fix); the
    // Search click is the only choice either picker offers.
    await expect(
      readiness.getByText('Which step picks the item to fetch?', { exact: false }).first(),
    ).toBeVisible()
    await readiness
      .getByLabel('The step that picks the item to fetch')
      .first()
      .selectOption({ label: 's3 — click' })

    // The two standing questions as choosers under their report items.
    const emptyItem = readiness.locator('li[data-readiness-id="empty-case-answered"]')
    await emptyItem.getByRole('button', { name: 'Finish without a file' }).click()
    const severalItem = readiness.locator('li[data-readiness-id="several-case-answered"]')
    await severalItem.getByRole('button', { name: 'Pause and ask me' }).click()

    // Saving answers is a document change: the NEXT version (decision 5),
    // which starts with no evidence.
    await readiness.getByRole('button', { name: 'Save answers' }).click()
    await expect(readiness.getByText('Saved as version 2', { exact: false })).toBeVisible({
      timeout: 20_000,
    })
    const answered = await pollFor<ReadinessWorkflowStoreMirror>(
      'version 2 carrying the standing answers',
      () => readWorkflowStore(panel),
      (store) => store[workflowId]?.versions?.['2']?.doc?.cases !== undefined,
    )
    const v2Doc = answered[workflowId]?.versions?.['2']?.doc
    expect(v2Doc?.cases).toEqual({ item: 's3', nothingFound: 'succeed_empty', several: 'ask' })
    expect(answered[workflowId]?.versions?.['2']?.evidence).toBeUndefined()
    // The view follows the newest version and the picker fell away.
    await expect(readiness.locator('.approval-title')).toContainText('version 2', {
      timeout: 20_000,
    })
    await expect(readiness.getByText('Which step picks the item to fetch?', { exact: false })).toHaveCount(0)

    /* ------------------------------------------------------------ */
    /* SELF-TEST (teaching-loop "The self-test compares the replay    */
    /* with the recording"): the replay runs with the recorded values */
    /* and passes → the report is stored per version.                 */
    /* ------------------------------------------------------------ */
    await readiness.getByRole('button', { name: 'Run the self-test' }).click()
    await expect(readiness.getByText('The self-test is', { exact: false })).toBeVisible({
      timeout: 20_000,
    })
    const selfTested = await pollFor<ReadinessWorkflowStoreMirror>(
      'the self-test report stored for version 2',
      () => readWorkflowStore(panel),
      (store) => store[workflowId]?.versions?.['2']?.evidence?.selfTest !== undefined,
      90_000,
    )
    const selfTest = selfTested[workflowId]?.versions?.['2']?.evidence?.selfTest
    expect(selfTest?.passed, JSON.stringify(selfTest)).toBe(true)

    // Tidy: the self-test's automation tab has served its purpose.
    for (const page of extension.context.pages()) {
      if (page.url().startsWith(origin)) await page.close()
    }

    /* ------------------------------------------------------------ */
    /* TWO TRIAL MONTHS, each confirmed by hand through the "Is this  */
    /* the right result?" card (teaching-loop "Trial items are        */
    /* confirmed by the user"). The form pre-bumps the month input    */
    /* one forward: 2026-03 → 2026-04.                                */
    /* ------------------------------------------------------------ */
    const trialField = readiness.locator('.on-demand-field input')
    await expect(trialField).toHaveValue('2026-04')

    await readiness.getByRole('button', { name: 'Run a trial' }).click()
    await expect(readiness.getByText('The trial is', { exact: false })).toBeVisible({
      timeout: 20_000,
    })
    await pollFor<ReadinessWorkflowStoreMirror>(
      'trial 1 stored, succeeded, awaiting the answer',
      () => readWorkflowStore(panel),
      (store) => {
        const trials = store[workflowId]?.versions?.['2']?.evidence?.trials ?? []
        return trials.length === 1 && trials[0]?.succeeded === true && trials[0]?.confirmation === null
      },
      90_000,
    )

    // The card SHOWS what ran (design risk note: never just a button).
    const confirmCard = readiness.locator('.trial-confirm')
    await expect(confirmCard).toBeVisible({ timeout: 20_000 })
    await expect(confirmCard.getByText('Is this the right result?')).toBeVisible()
    await expect(confirmCard.getByText('Ran with: v1 = 2026-04')).toBeVisible()
    await confirmCard.getByRole('button', { name: 'Yes — the right result' }).click()
    await pollFor<ReadinessWorkflowStoreMirror>(
      'trial 1 confirmed',
      () => readWorkflowStore(panel),
      (store) =>
        (store[workflowId]?.versions?.['2']?.evidence?.trials ?? [])[0]?.confirmation === 'confirmed',
      30_000,
    )

    // Trial 2: another month, typed into the form.
    await trialField.fill('2026-05')
    await readiness.getByRole('button', { name: 'Run a trial' }).click()
    await pollFor<ReadinessWorkflowStoreMirror>(
      'trial 2 stored, succeeded, awaiting the answer',
      () => readWorkflowStore(panel),
      (store) => {
        const trials = store[workflowId]?.versions?.['2']?.evidence?.trials ?? []
        return trials.length === 2 && trials[1]?.succeeded === true && trials[1]?.confirmation === null
      },
      90_000,
    )
    await expect(confirmCard).toBeVisible({ timeout: 20_000 })
    await expect(confirmCard.getByText('Ran with: v1 = 2026-05')).toBeVisible()
    await confirmCard.getByRole('button', { name: 'Yes — the right result' }).click()
    const trialsDone = await pollFor<ReadinessWorkflowStoreMirror>(
      'both trials confirmed',
      () => readWorkflowStore(panel),
      (store) => {
        const trials = store[workflowId]?.versions?.['2']?.evidence?.trials ?? []
        return trials.length === 2 && trials.every((trial) => trial.confirmation === 'confirmed')
      },
      30_000,
    )
    expect(
      trialsDone[workflowId]?.versions?.['2']?.evidence?.trials?.map((trial) => trial.inputs),
    ).toEqual([{ v1: '2026-04' }, { v1: '2026-05' }])

    for (const page of extension.context.pages()) {
      if (page.url().startsWith(origin)) await page.close()
    }

    /* ------------------------------------------------------------ */
    /* READY → SCHEDULE OFFERED: the gate line flips in the view, the  */
    /* approval screen no longer hides the approve button, and the    */
    /* approve click approves AND schedules v2.                       */
    /* ------------------------------------------------------------ */
    await expect(
      readiness.getByText('Ready — every check passed', { exact: false }),
    ).toBeVisible({ timeout: 20_000 })

    // The view itself names the next step and leads there.
    await readiness.locator('.readiness-ready').getByRole('button', { name: /^Approve/ }).click()
    await expect(approvalScreen).toBeVisible({ timeout: 20_000 })
    // NO gate now: the schedule-carrying approve button is offered.
    await expect(approvalScreen.locator('.readiness-gate')).toHaveCount(0)
    await panel.getByRole('button', { name: 'Approve and grant access' }).click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 20_000 })
    await pollFor<ReadinessWorkflowStoreMirror>(
      'the v2 approval and the active version',
      () => readWorkflowStore(panel),
      (store) =>
        store[workflowId]?.approvals?.['2'] !== undefined && store[workflowId]?.activeVersion === 2,
    )
    // The workflow can run and be scheduled now, with version 2 in use.
    await expect(workflowRow.getByRole('button', { name: 'Run now' })).toBeEnabled({ timeout: 20_000 })
    const details = await openWorkflowPage(panel, 'Monthly statement')
    await expect(details.getByText('Version 2 is in use', { exact: false })).toBeVisible()
    await expect(details.locator('.menu-row', { hasText: 'Schedule' })).toBeEnabled()
  })

  test('a started trial shows as under way, then its question comes into view', async ({ runnerExtension: extension, portal }) => {
    const origin = portalUrl(portal)
    await signInForRunTabs(extension.context, origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await panel.setViewportSize({ width: 400, height: 500 }) // the list is longer than a side panel
    const doc = validateWorkflowAgainstSchema(casesEmptyDoc(origin))
    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, doc.version)

    const details = await openWorkflowPage(panel, doc.name)
    await details.locator('.menu-row', { hasText: 'Checks' }).click()
    const trials = panel.locator('li[data-readiness-id="trials-confirmed"]')
    const fields = trials.locator('.on-demand-field input')
    await fields.nth(0).fill('2026-05')
    await fields.nth(1).fill('May 2026')
    const run = trials.getByRole('button', { name: 'Run a trial' })
    await run.click()
    await expect(trials.getByText(/The trial is (running|in the queue)/)).toBeVisible()
    await expect(run).toBeDisabled()
    await panel.evaluate('window.scrollTo(0, 0)')

    const question = trials.getByRole('heading', { name: 'Is this the right result?' })
    await expect(question).toBeInViewport({ timeout: 60_000 })
    await expect(trials.getByText(/The trial is/)).toHaveCount(0)
    await expect(run).toBeEnabled()
    await trials.getByRole('button', { name: 'Yes — the right result' }).click()
    await expect(trials).toContainText('One of two trial runs confirmed')
  })

  /**
   * Month not listed (workflow-interpreter spec "Month not listed yet"):
   * `nothingFound: "succeed_empty"` on the item download step — the run
   * for an unlisted month SUCCEEDS with the pinned note, no file, no
   * idempotency record; the follow-up run for the SAME month key then
   * really fetches (the key was never recorded).
   */
  test('a month not listed with succeed_empty ends succeeded without a file, and the month can still be fetched after', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    await signInForRunTabs(extension.context, origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)

    const doc = validateWorkflowAgainstSchema(casesEmptyDoc(origin))
    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, doc.version)

    // Run for a month the portal does NOT list (rows cover 2026 only) —
    // the item step's row scope finds no row.
    const empty = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId: doc.id,
      inputs: { month: '2026-05', month_label: 'September 2099' },
    })
    expect(empty.ok, JSON.stringify(empty)).toBe(true)
    const emptyRunId = empty.runId as string

    const emptyRecord = await pollFor<CasesRunRecord[]>(
      'the empty-month run reaching a terminal state',
      () => readRuns(panel, doc.id),
      (runs) => runs.length === 1 && runs[0]?.state.status !== 'queued' && runs[0]?.state.status !== 'running',
      90_000,
    )
    const run1 = emptyRecord[0] as CasesRunRecord
    expect(run1.runId).toBe(emptyRunId)
    expect(
      run1.state.status,
      `failure: ${JSON.stringify(run1.state.failure)} · log: ${JSON.stringify(run1.state.log)}`,
    ).toBe('succeeded')
    expect(run1.state.failure).toBeUndefined()
    // The host contract: the key must NOT be recorded.
    expect(run1.state.nothingFound).toBe(true)
    // The item step logs the nothing-found outcome + the pinned notice.
    const pullEntry = run1.state.log.find((entry) => entry.stepId === 'pull')
    expect(pullEntry?.status).toBe('passed')
    expect(pullEntry?.outcome).toBe('nothing-found')
    expect((pullEntry?.warnings ?? []).join(' ')).toContain('Nothing to fetch this time')
    expect((pullEntry?.warnings ?? []).join(' ')).toContain('succeed_empty')
    // NO file: Chrome itself recorded no download for this run (the fresh
    // profile starts with none — a succeed_empty run saves nothing).
    expect(await searchDownloads(extension.context)).toEqual([])

    // The key is absent from the succeeded store…
    const keysAfterEmpty = await readStorage<string[]>(panel, STORAGE_KEYS.succeededKeys)
    expect(keysAfterEmpty ?? []).not.toContain('cases-empty:2026-05')

    // …so a later run FOR THE SAME month can still fetch it (the spec's
    // second sentence): same key, listed month → the statement downloads.
    const fetched = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId: doc.id,
      inputs: { month: '2026-05', month_label: 'May 2026' },
    })
    expect(fetched.ok, JSON.stringify(fetched)).toBe(true)
    const fetchedRunId = fetched.runId as string

    const bothRecords = await pollFor<CasesRunRecord[]>(
      'the listed-month run reaching a terminal state',
      () => readRuns(panel, doc.id),
      (runs) => runs.length === 2 && runs[1]?.state.status !== 'queued' && runs[1]?.state.status !== 'running',
      90_000,
    )
    const run2 = bothRecords.find((record) => record.runId !== emptyRunId) as CasesRunRecord
    expect(run2.runId).toBe(fetchedRunId)
    expect(
      run2.state.status,
      `failure: ${JSON.stringify(run2.state.failure)} · log: ${JSON.stringify(run2.state.log)}`,
    ).toBe('succeeded')
    // The item step acted like a download step this time.
    const pulledEntry = run2.state.log.find((entry) => entry.stepId === 'pull')
    expect(pulledEntry?.status).toBe('passed')
    expect(pulledEntry?.outcome).toBeUndefined()
    expect((pulledEntry?.warnings ?? [])).toContain('download method: fetch')
    expect(pulledEntry?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'application/pdf' })
    // The file exists: Chrome recorded exactly ONE completed download (the
    // fresh profile had none after the empty run above). Its TYPE and SIZE
    // were already proved by the run's own mime/minBytes checks above —
    // under Playwright's download hijack the Chrome record carries neither
    // the real name nor the mime (see harness restoreRealDownloadBehavior).
    await pollFor<DownloadItemMirror[]>(
      'the fetched month completing as a Chrome download',
      () => searchDownloads(extension.context),
      (items) => items.length === 1 && items[0]?.state === 'complete',
    )
    // …and NOW the key is recorded (the empty success never recorded it).
    const keysAfterFetch = await pollFor<string[] | undefined>(
      'the fetched month recorded in the succeeded keys',
      async () => readStorage<string[]>(panel, STORAGE_KEYS.succeededKeys),
      (keys) => (keys ?? []).includes('cases-empty:2026-05'),
    )
    expect(keysAfterFetch ?? []).toContain('cases-empty:2026-05')
  })

  /**
   * Several matches, ask (workflow-interpreter spec "Several matches,
   * ask"): the item click's locator answers THREE links — the run pauses
   * as `ask-human` with the question naming three matches and the
   * automation window. The panel's pending-questions card and the badge
   * carry the pause; the answer control does not exist yet (the pause is
   * the run's recorded end here, exactly like the captcha pause).
   */
  test('three matching rows with several: ask pause as ask-human naming three matches', async ({
    runnerExtension: extension,
    portal,
  }) => {
    const origin = portalUrl(portal)
    await signInForRunTabs(extension.context, origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)

    const doc = validateWorkflowAgainstSchema(casesSeveralDoc(origin))
    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, doc.version)

    const accepted = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId: doc.id,
    })
    expect(accepted.ok, JSON.stringify(accepted)).toBe(true)

    const records = await pollFor<CasesRunRecord[]>(
      'the run pausing as ask-human',
      () => readRuns(panel, doc.id),
      (runs) => runs.length === 1 && runs[0]?.state.status === 'ask-human',
      90_000,
    )
    const paused = records[0] as CasesRunRecord
    expect(paused.state.waiting?.reason).toBe('question')
    expect(paused.state.waiting?.stepId).toBe('pick')
    // Design decision 3: the question names the step, the MATCH COUNT and
    // the automation window; the severalAsk flag marks the resume contract.
    const message = paused.state.waiting?.message ?? ''
    expect(message).toContain('3 links match')
    expect(message).toContain('Pick the right one in the automation window, then press Continue')
    expect(paused.state.waiting?.severalAsk).toBe(true)
    // The pause is a needs-attention wait, not a failure.
    expect(paused.state.failure).toBeUndefined()

    // The badge names the question…
    await pollFor<string>(
      'the needs-attention badge title',
      () => readBadgeTitle(extension.context),
      (title) => title === 'A run needs your answer',
    )
    // …and the panel's pending-questions card shows it.
    const questionCard = panel.locator('.question-card', { hasText: '3 links match' })
    await expect(questionCard).toBeVisible({ timeout: 20_000 })
    await expect(questionCard.getByText('needs your answer')).toBeVisible()
    await expect(questionCard.getByText('then press Continue', { exact: false })).toBeVisible()
  })
})

/* ------------------------------------------------------------------ */
/* Documents for the two routing scenarios                              */
/* ------------------------------------------------------------------ */

const SITE_KEY = E2E_DOMAIN

/**
 * The month-not-listed document: the item download step scopes itself to
 * the requested month's table row (`{{month_label}}`, the row's visible
 * text — "May 2026" on the fixture). `month` exists only to build the
 * idempotency key (its `previous_month` default is what makes a key valid),
 * so the empty run's "key not recorded" proof is observable in the
 * succeeded-keys store.
 */
function casesEmptyDoc(portalOrigin: string): WorkflowDocument {
  return {
    id: 'e2e_cases_empty',
    schema: '1.0',
    version: 1,
    name: 'Cases: month not listed',
    kind: 'fetch',
    permissions: { domains: [SITE_KEY], writes: false },
    inputs: {
      month: { type: 'month', default: 'previous_month' },
      month_label: { type: 'text', default: 'January 2026' },
    },
    idempotencyKey: 'cases-empty:{{month}}',
    steps: [
      {
        id: 'n1',
        type: 'navigate',
        url: `${portalOrigin}/statements`,
        expect: { textVisible: 'Month' },
      },
      {
        id: 'pull',
        type: 'download',
        effect: 'read',
        target: {
          locators: ['role=link[name="Download"]'],
          within: { role: 'row', containsText: '{{month_label}}' },
        },
        saveAs: 'statement-{{month}}.pdf',
        expect: { mime: 'application/pdf', minBytes: 200 },
      },
    ],
    cases: { item: 'pull', nothingFound: 'succeed_empty', several: 'ask' },
  }
}

/**
 * The several-ask document: the item click's locator answers the FIRST
 * three table rows' Download links on the fixture statements page (twelve
 * rows total, so `:nth-child(-n+3)` is exactly three visible matches).
 */
function casesSeveralDoc(portalOrigin: string): WorkflowDocument {
  const pickStep: Extract<WorkflowStep, { type: 'click' }> = {
    id: 'pick',
    type: 'click',
    effect: 'read',
    target: { locators: ['css=table tbody tr:nth-child(-n+3) a'] },
    expect: { elementPresent: 'css=table tbody tr a' },
  }
  return {
    id: 'e2e_cases_several',
    schema: '1.0',
    version: 1,
    name: 'Cases: several ask',
    kind: 'fetch',
    permissions: { domains: [SITE_KEY], writes: false },
    inputs: {},
    steps: [
      {
        id: 'n1',
        type: 'navigate',
        url: `${portalOrigin}/statements`,
        expect: { textVisible: 'Month' },
      },
      pickStep,
    ],
    cases: { item: 'pick', several: 'ask' },
  }
}
