import type { BrowserContext, Page } from 'playwright'

import { expect, seedOnboardingSeen, test as testBase } from '../support/fixtures.js'
import { portalUrl, resolveRunnerExtensionPath, type ExtensionSession } from '../support/harness.js'
import {
  FAKE_API_KEY,
  FAKE_TESTED_MODEL,
  launchWithFakeAnthropic,
  startFakeAnthropic,
  type FakeAnthropic,
} from '../support/fakeAnthropic.js'
import {
  STORAGE_KEYS,
  fillPortalSignIn,
  openPanelPage,
  openRecordForm,
  openSidePanel,
  panelRequest,
  pollFor,
  readStorage,
} from '../support/runner.js'

/**
 * ROUTE B (own Anthropic key), end to end in a real headless Chromium with
 * the REAL apps/extension build — add-own-ai-drafting task 5.3:
 *
 *   record on the fixture portal → the recording review's "Draft with AI…" →
 *   the first-draft disclosure → the product's standing answers + notes →
 *   the key settings (a TESTED model — no untested warning) → Start →
 *   a SCRIPTED first answer whose draft validates but fails EXACTLY ONE
 *   self-test check on replay (the entry page path) → the panel's
 *   "Testing the draft on your recording…" beat and the named failure
 *   report → the masked report flows BACK to the provider (the fake server
 *   asserts the second request carries the failing step id + check) → the
 *   revised draft passes → the approval screen for the new draft version.
 *
 * THE FAKE PROVIDER (support/fakeAnthropic.ts): a local HTTPS server the
 * REAL `drafting/anthropic.ts` provider talks to at its real origin — the
 * test browser maps `api.anthropic.com → 127.0.0.1:<port>` through
 * --host-resolver-rules (the harness's portal-mapping pattern, plus the
 * port; the provider URL is hardcoded so the mapping must carry it), TLS via
 * a committed throwaway self-signed certificate under
 * --ignore-certificate-errors, and the e2e build's manifest grants
 * `https://api.anthropic.com/*` at install time (wxt.config.ts E2E_AUTO_GRANT
 * block) because headless cannot answer the key form's permission prompt.
 * No provider seam was added to the extension: the request shape, the
 * turn loop and the key flow are the REAL code; only the network is local.
 *
 * THE SCRIPTED CONVERSATION (two requests, both asserted on the wire):
 * 1. A draft that validates (schema, expects, read effects, cases.item) but
 *    whose entry navigate opens the portal ROOT instead of the recorded
 *    /statements page (plus a `ai-landing` navigate so the later steps still
 *    run on the recorded page) — the replay's page check fails for exactly
 *    that step (host-and-path; the run itself still succeeds). The masked
 *    failure report must come back as the conversation's next user turn.
 * 2. The revised draft: entry URL fixed, extra step dropped — every check
 *    passes, the session completes, and the panel hands the stored draft
 *    version 2 to the approval screen.
 *
 * THE MASKED-MONTH GUARANTEE (privacy-compliance spec): the recording
 * captured the month select with value 2026-03; the fake server captures
 * every request body and the spec asserts the RAW value appears in NONE of
 * them, while its `{{v1}}` placeholder does — what leaves the device is the
 * masked recording, the notes and the answers, nothing else.
 *
 * OBSERVABILITY NOTE: a route-B conversation runs inside ONE awaited
 * `drafting-start` message (send → self-test → feedback → send → self-test
 * → complete), so the panel's own view cannot refresh mid-flight while it
 * waits for the reply. The test observes the persisted session through the
 * real `drafting-get-state` protocol on the same panel page, RELOADS the
 * panel (what reopening the side panel does), and from then on the view's
 * own 2 s poll follows the live session through every beat — the same
 * "the view is a pure function of the background state" contract the unit
 * tests pin, exercised against the real loop.
 */

/* ------------------------------------------------------------------ */
/* Structural mirrors (recorder/store.ts + lib/stores.ts, by use)       */
/* ------------------------------------------------------------------ */

interface RecordingStepMirror {
  id: string
  type: string
  url?: string
  value?: string
  target?: { locators?: string[] }
  capture: {
    url: string
    title?: string
    locators: Array<{ locator: string; matches: number; within?: string }>
    a11y?: { role?: string; name?: string; nearbyText?: string[] }
    valueInput?: string
  }
}

/** RecordingDocument (packages/workflow-schema recording.ts), as persisted in `recordings`. */
interface RecordingDocMirror {
  kind: string
  id: string
  workflowId: string
  name: string
  capturedAt: string
  domains: string[]
  inputs: Record<string, { type: string }>
  steps: RecordingStepMirror[]
}

/** RecorderSessionState (recorder/store.ts), as persisted in `recorderSession`. */
interface RecorderSessionMirror {
  workflowId: string
  name: string
  status: string
  steps: Array<{ id?: string; type?: string; value?: string }>
}

/** MappingEntry (recorder/store.ts) — placeholder name → captured value. */
interface MappingEntryMirror {
  value: string
  type: string
}

/** The workflow store slice the draft-version assertions read. */
interface DraftingWorkflowStoreMirror {
  [workflowId: string]: {
    name?: string
    /** add-readiness-check decision 6: fixed by the route that made the FIRST version ('ai' here). */
    origin?: string
    activeVersion?: number
    versions: Record<
      string,
      {
        doc?: {
          steps?: Array<{
            id?: string
            type?: string
            url?: string
            value?: string
            effect?: string
            expect?: { textVisible?: string; fieldEquals?: string; elementPresent?: string }
          }>
          cases?: { item?: string; nothingFound?: string; several?: string }
          inputs?: Record<string, { type?: string }>
        }
        evidence?: {
          selfTest?: { passed?: boolean; outcome?: string }
          trials?: unknown[]
        }
      }
    >
  }
}

/** DraftingSessionStatus (drafting/service.ts), as the `drafting-state` reply carries it. */
interface DraftingSessionStatusMirror {
  workflowId: string
  provider: string
  status: 'active' | 'self_testing' | 'complete' | 'limit_reached'
  attemptsUsed: number
  questions: string[] | null
  copyText: string | null
  lastVersion: number | null
  lastReport: { stepId?: string; step: string; check: string; message?: string } | null
}

/* ------------------------------------------------------------------ */
/* Helpers (the recorder/readiness specs' patterns, self-contained)     */
/* ------------------------------------------------------------------ */

async function readRecorderSession(panel: Page): Promise<RecorderSessionMirror | null> {
  return (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null
}

async function readRecordings(panel: Page): Promise<Record<string, RecordingDocMirror>> {
  return (await readStorage<Record<string, RecordingDocMirror>>(panel, 'recordings')) ?? {}
}

async function readWorkflowStore(panel: Page): Promise<DraftingWorkflowStoreMirror> {
  return (await readStorage<DraftingWorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {}
}

async function readMappings(
  panel: Page,
): Promise<Record<string, Record<string, MappingEntryMirror>>> {
  return (
    (await readStorage<Record<string, Record<string, MappingEntryMirror>>>(panel, 'recorderMappings')) ?? {}
  )
}

/** The live drafting session through the real protocol (a second concurrent message — the background answers while the start handler runs). */
async function draftingState(
  panel: Page,
  workflowId: string,
): Promise<{ session: DraftingSessionStatusMirror | null } | null> {
  return panelRequest<{ session: DraftingSessionStatusMirror | null } | null>(panel, {
    type: 'drafting-get-state',
    workflowId,
  })
}

/**
 * Pre-authenticates the BROWSER PROFILE (the readiness-spec pattern): the
 * runs' automation tabs (the drafting loop's self-test replays) share the
 * context's session cookie, so the recorded flow — and both replays — land
 * signed-in with no sign-in preamble in the draft.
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

/* ------------------------------------------------------------------ */
/* The scripted model answers                                            */
/* ------------------------------------------------------------------ */

interface AiDraftOptions {
  version: number
  /** The entry navigate's URL — the page check compares host and path. */
  entryUrl: string
  /**
   * An extra navigate step between the entry and the recorded actions (the
   * failing draft re-lands the recorded page so its later steps still run
   * where the recording did — exactly one check fails, not three).
   */
  landingUrl?: string
}

/**
 * Builds ONE scripted model reply (the fenced-JSON answer format,
 * packages/drafting answerFormat.ts) whose workflow mirrors what the
 * recorder's own draft synthesizer would produce — honest expects from the
 * captured data (title / masked select value / a presence candidate), read
 * effects, the marked `v1` input, and a `cases.item` naming the item-picking
 * click step. `nothingFound`/`several` are DELIBERATELY not the user's
 * choices: the service must overwrite them with the standing answers
 * (design decision 4) while keeping `item`.
 */
function aiDraftAnswer(recording: RecordingDocMirror, options: AiDraftOptions): string {
  const navigate = recording.steps.find((step) => step.type === 'navigate')
  const select = recording.steps.find((step) => step.type === 'select')
  const click = recording.steps.find((step) => step.type === 'click')
  if (navigate === undefined || select === undefined || click === undefined) {
    throw new Error(`the recording lacks its navigate/select/click steps: ${JSON.stringify(recording.steps.map((step) => step.type))}`)
  }
  const title = navigate.capture.title ?? 'Statements'
  const locatorList = (step: RecordingStepMirror): string[] =>
    step.target?.locators ?? step.capture.locators.map((candidate) => candidate.locator)

  const steps: Record<string, unknown>[] = [
    { id: navigate.id, type: 'navigate', url: options.entryUrl, expect: { textVisible: title } },
  ]
  if (options.landingUrl !== undefined) {
    steps.push({ id: 'ai-landing', type: 'navigate', url: options.landingUrl, expect: { textVisible: title } })
  }
  const selectValue = select.value ?? '{{v1}}'
  steps.push({
    id: select.id,
    type: 'select',
    target: { locators: locatorList(select) },
    value: selectValue,
    effect: 'read',
    expect: { fieldEquals: selectValue },
  })
  // The click's presence expectation, exactly like the recorder draft's
  // presenceExpect: the CSS candidate first, else the candidate that matched
  // exactly one element at capture time, else the first candidate.
  const presence =
    click.capture.locators.find((candidate) => candidate.locator.startsWith('css='))?.locator ??
    click.capture.locators.find((candidate) => candidate.matches === 1)?.locator ??
    click.capture.locators[0]?.locator ??
    'css=body'
  steps.push({
    id: click.id,
    type: 'click',
    target: { locators: locatorList(click) },
    effect: 'read',
    expect: { elementPresent: presence },
  })

  const workflow = {
    id: recording.workflowId,
    schema: '1.0',
    version: options.version,
    name: recording.name,
    kind: 'fetch',
    permissions: { domains: ['portal.e2e.test'], writes: false },
    inputs: { v1: { type: 'month' } },
    steps,
    cases: { item: click.id, nothingFound: 'stop', several: 'stop' },
  }
  return '```json\n' + JSON.stringify({ workflow, questions: [] }, null, 2) + '\n```'
}

/* ------------------------------------------------------------------ */
/* Fixtures: the fake provider + the extension launched against it      */
/* ------------------------------------------------------------------ */

const test = testBase.extend<{
  fakeAnthropic: FakeAnthropic
  draftingExtension: ExtensionSession
}>({
  fakeAnthropic: [
    async ({}, use) => {
      const fake = await startFakeAnthropic()
      await use(fake)
      await fake.close()
    },
    {},
  ],
  draftingExtension: [
    async ({ fakeAnthropic }, use) => {
      const extension = await launchWithFakeAnthropic(resolveRunnerExtensionPath(), fakeAnthropic.port)
      // Bypasses the runnerExtension fixture, so it seeds the onboarding
      // marker itself — the guide must not cover the panel this spec drives.
      await seedOnboardingSeen(extension)
      await use(extension)
      await extension.context.close()
    },
    {},
  ],
})

test.describe('extension drafting (route B, own key)', () => {
  test.setTimeout(300_000)

  test('record → disclosure → standing answers → scripted draft fails one self-test check → the masked report goes back to the provider → the revised draft passes → approval screen', async ({
    draftingExtension,
    portal,
    fakeAnthropic,
  }) => {
    const origin = portalUrl(portal)
    const MONTH = '2026-03' // an ISO month → mask type 'month' (recorder/mask.ts)
    const context = draftingExtension.context
    const panel = await openSidePanel(context, draftingExtension.extensionId)
    await signInForRunTabs(context, origin)

    /* ------------------------------------------------------------ */
    /* RECORD (the readiness taught-path flow): entry navigation,    */
    /* month select (masked), Search click.                          */
    /* ------------------------------------------------------------ */
    const portalPage = await context.newPage()
    await portalPage.goto(origin) // signed-in profile → lands on /statements
    await expect(portalPage).toHaveURL(/\/statements$/)

    await startRecording(panel, portalPage, 'Monthly statement AI')

    // Fresh document load = deterministic injection point for the
    // just-registered capture scripts (the recorder spec's file header).
    await portalPage.goto(`${origin}/statements`)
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
    /* MARK the select's masked value as the changing input — under  */
    /* the masker's own placeholder name v1, so the draft keeps      */
    /* {{v1}} and declares the input (the readiness-spec pattern).   */
    /* ------------------------------------------------------------ */
    let recording = (await readRecordings(panel))[workflowId]
    const selectStep = recording?.steps.find((step) => step.type === 'select')
    const marked = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'recorder-update-step',
      workflowId,
      stepId: selectStep?.id,
      update: { markInput: { name: 'v1', type: 'month' } },
    })
    expect(marked?.ok, JSON.stringify(marked)).toBe(true)
    // The mapping store holds the raw captured value — the device-only half
    // of the mask (the wire assertion below proves it never travels).
    expect((await readMappings(panel))[workflowId]?.v1).toEqual({ value: MONTH, type: 'month' })

    /* ------------------------------------------------------------ */
    /* RECORDING REVIEW → "Draft with AI…" → the drafting screen.    */
    /* ------------------------------------------------------------ */
    const recordingRow = panel.locator('.recording-row', { hasText: 'Monthly statement AI' })
    await expect(recordingRow).toBeVisible({ timeout: 20_000 })
    await recordingRow.getByRole('button', { name: 'Open', exact: true }).click()
    const draftWithAi = panel.getByRole('button', { name: 'Draft with AI…' })
    await expect(draftWithAi).toBeVisible({ timeout: 20_000 })
    await draftWithAi.click()

    /* ------------------------------------------------------------ */
    /* DISCLOSURE (task 5.2): first draft on route B — blocking.     */
    /* ------------------------------------------------------------ */
    await expect(panel.getByText('Before your first draft')).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByText('The AI provider is your choice', { exact: false })).toBeVisible()
    await panel.getByRole('button', { name: 'I understand — continue' }).click()

    /* ------------------------------------------------------------ */
    /* SETUP: key settings (a TESTED model — the notice shows        */
    /* "tested", never the untested warning), route, standing        */
    /* answers, notes.                                               */
    /* ------------------------------------------------------------ */
    await expect(panel.getByText('Choose how to draft')).toBeVisible({ timeout: 20_000 })
    const anthropicRadio = panel.locator('input[name="drafting-route"][value="anthropic"]')
    await expect(anthropicRadio).toBeDisabled()
    await panel.locator('details.drafting-settings summary', { hasText: 'Key settings' }).click()
    const keyForm = panel.locator('.drafting-key-form')
    await keyForm.getByLabel('Provider').selectOption('anthropic')
    await keyForm.getByLabel('API key').fill(FAKE_API_KEY)
    await keyForm.getByLabel('Model').fill(FAKE_TESTED_MODEL)
    await keyForm.getByRole('button', { name: 'Save key' }).click()
    await expect(panel.getByText(`Key saved for anthropic — model ${FAKE_TESTED_MODEL}.`)).toBeVisible({
      timeout: 20_000,
    })
    // Tested-model chip in the stored-key list; the untested warning absent.
    await expect(panel.locator('.drafting-key .chip--approved', { hasText: 'tested' })).toBeVisible()
    await expect(panel.getByText('not on our tested list')).toHaveCount(0)
    await expect(anthropicRadio).toBeEnabled()
    await anthropicRadio.check()

    // The product's standing questions (task 3.1) — the model cannot ask
    // them and cannot drop the answers.
    await panel.locator('input[name="drafting-nothing-found"][value="succeed_empty"]').check()
    await panel.locator('input[name="drafting-several"][value="ask"]').check()
    await panel.getByLabel('Notes for the draft').fill('The statements table is the only table on the page.')

    /* ------------------------------------------------------------ */
    /* ARM the fake provider. The answers are built from the STORED  */
    /* recording (step ids, urls, captured locators/title), so the   */
    /* drafts mirror the real model's materials.                     */
    /* ------------------------------------------------------------ */
    recording = (await readRecordings(panel))[workflowId]
    expect(recording, 'the marked recording is still stored').toBeDefined()
    expect(recording?.inputs.v1).toEqual({ type: 'month' })
    const entryNavigate = recording?.steps.find((step) => step.type === 'navigate')
    const recordedEntryUrl = entryNavigate?.url
    if (recordedEntryUrl === undefined) throw new Error('the recorded entry navigate carries no url')
    const entryStepId = entryNavigate?.id ?? 's1'
    const rootUrl = new URL('/', recordedEntryUrl).toString()
    const clickStepId = recording?.steps.find((step) => step.type === 'click')?.id ?? 's3'
    fakeAnthropic.setScript([
      // 1st answer: validates, but the entry page is the portal ROOT where
      // the recording was on /statements — the self-test's page check fails
      // for exactly that step (the ai-landing navigate keeps the later
      // steps on the recorded page, so only ONE check fails).
      aiDraftAnswer(recording as RecordingDocMirror, { version: 1, entryUrl: rootUrl, landingUrl: recordedEntryUrl }),
      // 2nd answer: the entry path fixed, extra step dropped — everything passes.
      aiDraftAnswer(recording as RecordingDocMirror, { version: 2, entryUrl: recordedEntryUrl }),
    ])

    /* ------------------------------------------------------------ */
    /* START. Route B's whole loop runs inside the one awaited       */
    /* drafting-start message, so the STARTING panel cannot refresh  */
    /* mid-flight (it is blocked in the send). Observe the persisted */
    /* session via the real protocol, then open a SECOND side-panel  */
    /* tab — what reopening the panel does — and walk back into the  */
    /* live drafting screen: its view mounts on the persisted state  */
    /* and its own 2 s poll follows every remaining beat.            */
    /* ------------------------------------------------------------ */
    await panel.getByRole('button', { name: 'Start drafting' }).click()
    const observedStatus = await pollFor<string>(
      'the drafting session reaching self_testing (the first draft stored, the replay running)',
      async () => (await draftingState(panel, workflowId))?.session?.status ?? 'unknown',
      (status) => status === 'self_testing',
      30_000,
    )
    expect(observedStatus).toBe('self_testing')

    const livePanel = await openSidePanel(context, draftingExtension.extensionId)
    await openPanelPage(livePanel, 'Recordings')
    const liveRow = livePanel.locator('.recording-row', { hasText: 'Monthly statement AI' })
    await expect(liveRow).toBeVisible({ timeout: 20_000 })
    await liveRow.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(livePanel.getByRole('button', { name: 'Draft with AI…' })).toBeVisible({ timeout: 20_000 })
    await livePanel.getByRole('button', { name: 'Draft with AI…' }).click()

    // The self-testing beat, rendered by the live view.
    await expect(livePanel.getByText('Testing the draft on your recording…')).toBeVisible({ timeout: 30_000 })

    // The failure report: the named step + check, rendered until the
    // revised draft's replay passes (the report rides the session).
    const report = livePanel.locator('.drafting-report')
    await expect(report).toBeVisible({ timeout: 60_000 })
    await expect(report.getByText('The last attempt failed')).toBeVisible()
    await expect(report.locator('code')).toHaveText(entryStepId)
    await expect(report.locator('.replay-chip--failed')).toHaveText('page')

    /* ------------------------------------------------------------ */
    /* BOTH drafts are stored: the failing one kept as a draft       */
    /* version (never discarded), the revised one for the approval.  */
    /* origin 'ai' is fixed by the first version (stores.ts).        */
    /* ------------------------------------------------------------ */
    const store = await pollFor<DraftingWorkflowStoreMirror>(
      'both AI draft versions in the workflow store',
      () => readWorkflowStore(panel),
      (value) => value[workflowId]?.versions?.['1']?.doc !== undefined && value[workflowId]?.versions?.['2']?.doc !== undefined,
      60_000,
    )
    const record = store[workflowId]
    expect(record?.origin, 'the drafting route marks the origin').toBe('ai')
    // The standing answers were INJECTED by the service into both drafts —
    // the model's own values ('stop'/'stop') are overwritten, its cases.item kept.
    for (const version of ['1', '2']) {
      expect(record?.versions?.[version]?.doc?.cases, `v${version} cases`).toEqual({
        item: clickStepId,
        nothingFound: 'succeed_empty',
        several: 'ask',
      })
      expect(record?.versions?.[version]?.doc?.inputs, `v${version} declares the marked input`).toEqual({
        v1: { type: 'month' },
      })
    }
    // v1's entry is the wrong path (the page-check failure the report names);
    // v2's entry is the recorded page.
    expect(record?.versions?.['1']?.doc?.steps?.[0]?.url).toBe(rootUrl)
    expect(record?.versions?.['2']?.doc?.steps?.[0]?.url).toBe(recordedEntryUrl)
    expect(record?.versions?.['2']?.doc?.steps, 'the revised draft has exactly the recorded steps').toHaveLength(3)
    // The revised draft's replay passed (the drafting loop stores the report).
    expect(record?.versions?.['2']?.evidence?.selfTest?.passed).toBe(true)

    /* ------------------------------------------------------------ */
    /* APPROVAL SCREEN for the new draft version (the hand-off the   */
    /* recorder draft flow uses — App loads the stored doc), in the  */
    /* live panel whose poll saw the completion.                     */
    /* ------------------------------------------------------------ */
    const approvalScreen = livePanel.locator('section.approval')
    await expect(approvalScreen).toBeVisible({ timeout: 150_000 })
    await expect(approvalScreen.locator('.approval-title')).toContainText('version 2')
    // The screen is built from the document: one sentence per step.
    await expect(approvalScreen.locator('ol.steps li')).toHaveCount(3)
    // The readiness gate renders (origin 'ai' is gated): the standing
    // answers the service injected show as PASSED items.
    await expect(
      approvalScreen.locator('li[data-readiness-id="empty-case-answered"]', { hasText: 'finish without a file' }),
    ).toBeVisible()
    await expect(
      approvalScreen.locator('li[data-readiness-id="several-case-answered"]', { hasText: 'ask me' }),
    ).toBeVisible()
    await expect(approvalScreen.locator('li[data-readiness-id="replay-passed"]', { hasText: 'matched the recording' })).toBeVisible()

    /* ------------------------------------------------------------ */
    /* Back to the status view: the workflow LIST carries the draft. */
    /* The starting panel's awaited reply has landed by now too — it */
    /* hands off to its own approval screen, which we leave.         */
    /* ------------------------------------------------------------ */
    await expect(panel.locator('section.approval')).toBeVisible({ timeout: 60_000 })
    await panel.locator('section.approval').getByRole('button', { name: '← Back' }).click()
    const workflowRow = panel.locator('section[aria-label="Workflows"] .workflow-row', {
      hasText: 'Monthly statement AI',
    })
    await expect(workflowRow).toBeVisible({ timeout: 20_000 })
    await expect(workflowRow.getByRole('button', { name: 'Review', exact: true })).toBeVisible()

    /* ------------------------------------------------------------ */
    /* THE WIRE: exactly two provider requests, the masked-recording */
    /* guarantee, and the masked failure report as the second turn.  */
    /* ------------------------------------------------------------ */
    expect(fakeAnthropic.requests, 'one request per send (draft, then the revised draft)').toHaveLength(2)

    // Masked month: the raw captured value appears in NO request body,
    // while its placeholder does (the spec's "Masked month" analog). The
    // sign-in password — never recorded — appears in none either.
    for (const request of fakeAnthropic.requests) {
      expect(request.body, 'no raw recorded value may leave the device').not.toContain(MONTH)
      expect(request.body).not.toContain('hunter2')
    }
    const first = fakeAnthropic.requests[0]
    expect(first?.headers['x-api-key']).toBe(FAKE_API_KEY)
    expect(first?.headers['anthropic-version']).toBe('2023-06-01')
    expect(first?.headers['anthropic-dangerous-direct-browser-access']).toBe('true')
    expect(first?.json?.model).toBe(FAKE_TESTED_MODEL)
    // Turn 1 carries the masked recording, the notes and the standing answers.
    expect(first?.body).toContain('{{v1}}')
    expect(first?.body).toContain('The statements table is the only table on the page.')
    expect(first?.body).toContain('succeed_empty')
    expect(first?.body).toContain('ask')

    // The SECOND request's newest user turn is the self-test feedback: it
    // names the failing step id and check — the masked report really went
    // back to the model.
    const second = fakeAnthropic.requests[1]
    const feedbackTurn = second?.json?.messages?.at(-1)
    expect(feedbackTurn?.role).toBe('user')
    expect(feedbackTurn?.content).toContain(`step id "${entryStepId}"`)
    expect(feedbackTurn?.content).toContain('Failed check: page.')
    // And it still carries no raw values.
    expect(feedbackTurn?.content).not.toContain(MONTH)
  })
})
