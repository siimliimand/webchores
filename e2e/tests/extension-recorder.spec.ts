import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateWorkflow } from '@bwa/workflow-schema'
import { createApp } from 'fixtures'

import type { BrowserContext, Page } from 'playwright'

import { expect, test } from '../support/fixtures.js'
import { portalUrl } from '../support/harness.js'
import {
  STORAGE_KEYS,
  fillPortalSignIn,
  openPanelPage,
  openRecordForm,
  openSidePanel,
  panelRequest,
  pollFor,
  readBadgeText,
  readBadgeTitle,
  readStorage,
  type RunHistoryRecord,
} from '../support/runner.js'

/**
 * The RECORDER, end to end in a real headless Chromium with the REAL
 * apps/extension build (e2e auto-grant variant): record on the fixture
 * portal with REAL input events, then replay/draft/mask through the panel
 * and the extension's storage (tasks 5.1, 5.2, 5.2a, 5.3 of add-recorder).
 *
 * Why the recording actually captures: the e2e build's manifest grants
 * `*://*.portal.e2e.test/*` at load time (see e2e/README.md), so the
 * programmatically registered capture pair (`recorder-capture.js` ISOLATED +
 * `recorder-observe.js` MAIN) injects into the portal tab once the session
 * starts. After the panel confirms the live session, each test RELOADS the
 * portal page once — a fresh document load is the deterministic injection
 * point (registration-into-already-open-tabs is not something a test should
 * assume), and it is a normal user action mid-recording.
 *
 * The recorder's start() resolves the ACTIVE tab of the focused window
 * (`tabs.query({active: true, lastFocusedWindow: true})`), so the portal tab
 * is opened AFTER the panel tab and brought to front before the Record
 * click. Playwright still drives the backgrounded panel fine (CDP input is
 * target-scoped); its 2 s status poll may lag a few seconds in a background
 * tab, so panel-UI assertions use generous timeouts.
 *
 * Everything extension-internal is asserted through chrome.storage, read
 * via the panel-as-a-tab page (the runner-specs pattern).
 */

/* ------------------------------------------------------------------ */
/* Structural mirrors of the recorder's storage shapes                  */
/* (recorder/store.ts — the keys are pinned by use, like runner.ts)     */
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

/** RecorderSessionState (recorder/store.ts), as persisted in `recorderSession`. */
interface RecorderSessionMirror {
  workflowId: string
  name: string
  origin: string
  status: string
  tabId: number
  suspendedAt?: string
  postSignInUrl?: string
  postSignInTitle?: string
  steps: RecordingStepMirror[]
  placeholders: string[]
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
  signInSuspended?: boolean
  postSignInUrl?: string
  postSignInTitle?: string
  steps: RecordingStepMirror[]
}

/** MappingEntry (recorder/store.ts) — placeholder name → captured value. */
interface MappingEntryMirror {
  value: string
  type: string
}

/** The run state's additive `replay` flag (host/replay.ts augmentation). */
type ReplayHistoryRecord = RunHistoryRecord & {
  state: RunHistoryRecord['state'] & { replay?: boolean }
}

/** The draft's document slice the 5.2a assertions read (workflow store). */
interface DraftWorkflowStoreMirror {
  [workflowId: string]: {
    versions: Record<string, { doc?: { steps?: Array<{ id?: string; type?: string; url?: string; onFail?: string }> } }>
    approvals?: Record<string, unknown>
    activeVersion?: number
  }
}

/** The draft document's fuller slice the 5.4 shape/proof assertions read. */
interface SoakDraftDocMirror {
  id?: string
  name?: string
  kind?: string
  schema?: string
  version?: number
  permissions?: { domains?: string[]; writes?: boolean }
  inputs?: Record<string, { type?: string; default?: string }>
  steps?: Array<{
    id?: string
    type?: string
    url?: string
    value?: string
    effect?: string
    onFail?: string
    target?: { locators?: string[] }
    expect?: { textVisible?: string; fieldEquals?: string }
  }>
}
interface SoakDraftStoreMirror {
  [workflowId: string]: {
    versions: Record<string, { doc?: SoakDraftDocMirror }>
  }
}

/* ------------------------------------------------------------------ */
/* Shared helpers                                                       */
/* ------------------------------------------------------------------ */

/** The whole chrome.storage.local as one object (the 5.3-level scans). */
async function readAllStorage(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(async () => chrome.storage.local.get(null)) as Promise<
    Record<string, unknown>
  >
}

/** The storage keys (other than `recorderMappings`) whose JSON contains the needle. */
function keysContaining(all: Record<string, unknown>, needle: string): string[] {
  return Object.entries(all)
    .filter(([key, value]) => key !== 'recorderMappings' && JSON.stringify(value).includes(needle))
    .map(([key]) => key)
}

async function readRecorderSession(panel: Page): Promise<RecorderSessionMirror | null> {
  return (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null
}

async function readRecordings(panel: Page): Promise<Record<string, RecordingDocMirror>> {
  return (await readStorage<Record<string, RecordingDocMirror>>(panel, 'recordings')) ?? {}
}

async function readMappings(
  panel: Page,
): Promise<Record<string, Record<string, MappingEntryMirror>>> {
  return (
    (await readStorage<Record<string, Record<string, MappingEntryMirror>>>(
      panel,
      'recorderMappings',
    )) ?? {}
  )
}

/** The replay-flagged run history records for one workflow lineage. */
async function readReplayRuns(panel: Page, workflowId: string): Promise<ReplayHistoryRecord[]> {
  const history = (await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []
  return history.filter(
    (record) =>
      record.workflowId === workflowId &&
      // The additive `replay` marker is not in the declared mirror shape.
      (record.state as { replay?: boolean }).replay === true,
  )
}

/** The extension fixture's slice the recorder helpers need. */
interface ExtensionSlice {
  context: BrowserContext
}

/* ------------------------------------------------------------------ */
/* The recorder spec's own portal (one fixture app, two mount homes)    */
/* ------------------------------------------------------------------ */

interface RecorderPortal {
  baseUrl: string
  close(): Promise<void>
  /**
   * DRIFT THE PAGE THE HONEST WAY: re-home the fixture portal's OWN drifted
   * mount (`createApp`'s `/drift` router — the same server-side rewrite the
   * `/drift/*` paths serve) onto the SAME origin:port the recording used.
   * After this call the URLs the replay navigates to serve drifted HTML;
   * sessions survive (one app instance = one in-memory session store).
   *
   * Why not Playwright's `context.route`: run tabs are created by the
   * EXTENSION (chrome.tabs.create in the automation window), and in this
   * headless Chromium their first navigation consistently completes before
   * Playwright can attach and install interception — routes never fire for
   * them (probed). Serving the drift from the site itself has no such race.
   */
  serveDriftedMount(): Promise<void>
}

/** Listens on 127.0.0.1 (ephemeral port unless given). */
function listenOn(server: Server, port = 0): Promise<Server> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

/** Mirrors the harness's portal teardown (drop Chromium's keep-alive sockets). */
function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)))
    server.closeAllConnections()
  })
}

/**
 * Boots the fixture portal ONCE for a recorder test. Both mount homes share
 * ONE `createApp()` instance, so the profile's session cookie keeps working
 * across `serveDriftedMount()`.
 */
async function startRecorderPortal(): Promise<RecorderPortal> {
  const app = createApp()
  let current = await listenOn(createServer(app))
  const address = current.address()
  if (address === null || typeof address === 'string') {
    await closeServer(current)
    throw new Error('The recorder portal did not report a TCP port')
  }
  const port = address.port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    serveDriftedMount: async () => {
      await closeServer(current)
      current = await listenOn(
        createServer((req, res) => {
          req.url = `/drift${req.url ?? '/'}`
          app(req, res)
        }),
        port,
      )
    },
    close: () => closeServer(current),
  }
}

/**
 * Starts a recording through the panel UI: origin + name inputs, Record
 * click (the auto-grant build resolves the permission request), live
 * session asserted in the panel card, the badge and storage.
 */
async function startRecording(
  panel: Page,
  portalPage: Page,
  extensionSession: ExtensionSlice,
  name: string,
): Promise<void> {
  // The recorder's start() captures the ACTIVE tab of the focused window, so
  // the portal tab must be it while the Record click is handled.
  await portalPage.bringToFront()
  await openRecordForm(panel)
  await panel.getByLabel('Site to record on').fill('portal.e2e.test')
  await panel.getByLabel('Workflow name').fill(name)
  await panel.getByRole('button', { name: 'Record' }).click()

  // Live card in the panel (the panel's poll may lag in a background tab).
  await expect(panel.locator('.recorder-live')).toBeVisible({ timeout: 20_000 })
  // The persisted session exists and names the granted origin.
  const session = await pollFor<RecorderSessionMirror | null>(
    'the persisted recorder session',
    () => readRecorderSession(panel),
    (live) => live !== null && live.origin === 'portal.e2e.test',
  )
  expect(session?.name).toBe(name)
  // The toolbar badge shows REC while recording.
  await pollFor<string>(
    'the REC badge',
    () => readBadgeText(extensionSession.context),
    (text) => text === 'REC',
  )
}

/** Stops the recording through the panel and asserts the idle aftermath. */
async function stopRecording(panel: Page, extensionSession: ExtensionSlice): Promise<string> {
  await panel.getByRole('button', { name: 'Stop' }).click()
  await expect(panel.getByText('Recording saved.')).toBeVisible({ timeout: 20_000 })
  await pollFor<RecorderSessionMirror | null>(
    'the recorder session clearing after Stop',
    () => readRecorderSession(panel),
    (live) => live === null,
  )
  // restoreBadge hands the toolbar back to the derived (idle) state.
  await pollFor<string>(
    'the badge returning to idle after Stop',
    () => readBadgeText(extensionSession.context),
    (text) => text === '',
  )
  // The finished recording exists; exactly one was recorded in this test.
  const recordings = await pollFor<Record<string, RecordingDocMirror>>(
    'the saved recording',
    () => readRecordings(panel),
    (store) => Object.keys(store).length === 1,
  )
  const [workflowId] = Object.keys(recordings)
  expect(workflowId, 'one recording keyed by its workflow lineage').toBeTruthy()
  return workflowId as string
}

test.describe('extension recorder', () => {
  test.setTimeout(180_000)

  /**
   * Task 5.1: record a small read-only flow on a signed-in portal (Search
   * click; click-only keeps the scenario minimal — the masked select value
   * has its own test below), stop, Create draft, APPROVE it (the production
   * user path for a recorded draft), then Replay → the run succeeds naming
   * the matched primary locators; the page DRIFTS (the fixture's own drifted
   * mount re-homed onto the recorded URLs) → replay again → the run still
   * succeeds but the click step is `warned` with the interpreter's
   * fallback-locator message.
   */
  test('record on a signed-in portal → replay succeeds → drifted page drives the fallback warning path', async ({
    runnerExtension: extensionSession,
  }) => {
    const portal = await startRecorderPortal()
    try {
      const origin = portalUrl(portal)
      const panel = await openSidePanel(extensionSession.context, extensionSession.extensionId)
      // Portal tab opened AFTER the panel (active-tab rule, see file header).
      const portalPage = await extensionSession.context.newPage()
      await portalPage.goto(origin) // signed-out portal → /signin
      await fillPortalSignIn(portalPage)
      await expect(portalPage).toHaveURL(/\/statements$/)

      await startRecording(panel, portalPage, extensionSession, 'Monthly statement')

      // Fresh document load = deterministic injection point for the
      // just-registered capture scripts (file header). Then REAL input.
      // Click-only keeps this scenario minimal — the select's masked-value
      // path has its own test below (5.3).
      await portalPage.goto(`${origin}/statements`)
      await portalPage.click('#search-button')

      // The capture pipeline (page → frame message → session → storage) landed
      // the action in the live session.
      const live = await pollFor<RecorderSessionMirror | null>(
        'the captured click step',
        () => readRecorderSession(panel),
        (session) => session !== null && session.steps.some((step) => step.type === 'click'),
        30_000,
      )
      expect(live?.steps.some((step) => step.type === 'navigate')).toBe(true)

      const workflowId = await stopRecording(panel, extensionSession)
      // The recording tab has served its purpose (a real user closes it); the
      // replays run in their own automation tabs.
      await portalPage.close()

      /* -------------------------------------------------------------- */
      /* The stored recording: structure and provenance.                  */
      /* -------------------------------------------------------------- */

      const doc = (await readRecordings(panel))[workflowId]
      expect(doc?.kind).toBe('recording')
      expect(doc?.workflowId).toBe(workflowId)
      expect(doc?.domains).toEqual(['portal.e2e.test'])
      const clickStep = doc?.steps.find((step) => step.type === 'click')
      // The page every step happened on: the signed-in statements page.
      for (const step of doc?.steps ?? []) {
        expect(step.capture.url, `step ${step.id}`).toContain('/statements')
        expect(step.capture.url, `step ${step.id}`).not.toContain('/signin')
      }

      // (Bug 2's workaround used to live here: a `recorder-update-step`
      // effect answer, because replayStep applied its documented 'read'
      // default only when `capture.effect` was STORED. The default now
      // applies to the absent effect — the shape real recordings have — so
      // a fresh recording replays with no review detour; the fresh-replay
      // test below pins that straight path.)

      /* -------------------------------------------------------------- */
      /* Create draft (task order), APPROVE it (this is what registers    */
      /* the run-time in-page script for the origin — the replay's run    */
      /* tab needs it to answer page-ready), then Replay the recording.   */
      /* -------------------------------------------------------------- */
      const row = panel.locator('.recording-row', { hasText: 'Monthly statement' })
      await expect(row).toBeVisible({ timeout: 20_000 })
      await row.getByRole('button', { name: 'Create draft' }).click()
      await expect(row.getByText('Draft version created', { exact: false })).toBeVisible({
        timeout: 20_000,
      })
      // This recording was NOT sign-in suspended → no sign-in preamble: the
      // draft's first step is the recording's own first step (the navigate).
      const draftRecord = await pollFor<DraftWorkflowStoreMirror>(
        'the draft version in the workflow store',
        async () => (await readStorage<DraftWorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
        (store) => store[workflowId]?.versions?.['1']?.doc !== undefined,
      )
      const draftSteps = draftRecord[workflowId]?.versions?.['1']?.doc?.steps ?? []
      expect(draftSteps[0]?.id).toBe(doc?.steps[0]?.id)

      // Open the approval screen through the REAL panel flow (the same
      // screen the golden-path spec drives). add-readiness-check (task 4.2,
      // design decision 6): a RECORDING draft with nothing proven yet is
      // GATED — the readiness report renders here and the schedule-carrying
      // approve button does not exist to click. The full unblocking path
      // (answers → self-test → trials → ready → approve) is the readiness
      // spec's taught-path test; THIS test declines and moves on — the
      // replay below never needed the approval anyway (the recorder-replay
      // handler registers the run-time in-page adapter itself, so a replay
      // works for a never-approved recording too — the fresh-replay test
      // below pins that path).
      // Scope to the Workflows SECTION: a recording row also carries the
      // `.workflow-row` class (RecordingsSection renders `workflow-row card
      // recording-row`).
      await openPanelPage(panel, 'Workflows')
      const workflowRow = panel
        .locator('section[aria-label="Workflows"] .workflow-row', { hasText: 'Monthly statement' })
      await expect(workflowRow).toBeVisible({ timeout: 20_000 })
      await workflowRow.getByRole('button', { name: 'Review', exact: true }).click()
      const approvalScreen = panel.locator('section.approval')
      await expect(approvalScreen).toBeVisible({ timeout: 20_000 })
      await expect(approvalScreen.locator('.readiness-gate')).toBeVisible()
      await expect(panel.getByRole('button', { name: 'Approve and grant access' })).toHaveCount(0)
      // Declining records the decline (change-log only — the version stays)
      // and leaves the screen in its terminal state.
      await approvalScreen.getByRole('button', { name: 'Decline' }).click()
      await approvalScreen.getByRole('button', { name: 'Done' }).click()
      await expect(approvalScreen).not.toBeVisible({ timeout: 20_000 })
      await openPanelPage(panel, 'Recordings')

      // ('Replay' must be exact: after run #1 the row also gains a
      // "View replay report" link, whose name contains the substring.)
      await row.getByRole('button', { name: 'Replay', exact: true }).click()
      const firstRuns = await pollFor<ReplayHistoryRecord[]>(
        'the first replay run reaching a terminal state',
        () => readReplayRuns(panel, workflowId),
        (runs) => runs.length === 1 && ['succeeded', 'failed-and-notified', 'failed'].includes(runs[0]?.state.status ?? ''),
        60_000,
      )
      const run1 = firstRuns[0]
      expect(
        run1?.state.status,
        `failure: ${JSON.stringify(run1?.state.failure)} · log: ${JSON.stringify(run1?.state.log)}`,
      ).toBe('succeeded')

      // The finished run closed its own tab (decision 062).
      await pollFor(
        'the first run closing its tab',
        async () => extensionSession.context.pages().filter((page) => page.url().startsWith(origin)).length,
        (count) => count === 0,
      )

      // The run log names the matched PRIMARY locator, without warnings.
      const run1Click = run1?.state.log.find((entry) => entry.stepId === clickStep?.id)
      expect(run1Click?.status).toBe('passed')
      expect(run1Click?.locatorMatched).toBe('role=button[name=Search]')
      expect(run1Click?.warnings).toBeUndefined()

      /* -------------------------------------------------------------- */
      /* DRIFT the page the honest way: re-home the fixture portal's OWN  */
      /* drifted mount onto the very origin:port the recording captured   */
      /* (see RecorderPortal.serveDriftedMount). The drift is entirely    */
      /* the fixture's (server-side rewrite: classes renamed, the table  */
      /* re-wrapped, the Search button moved and relabelled to "Find");  */
      /* the spec only decides which mount the recorded URLs now serve.  */
      /* -------------------------------------------------------------- */
      await portal.serveDriftedMount()

      await row.getByRole('button', { name: 'Replay', exact: true }).click()
      const bothRuns = await pollFor<ReplayHistoryRecord[]>(
        'the second replay run reaching a terminal state',
        () => readReplayRuns(panel, workflowId),
        (runs) => runs.length === 2 && ['succeeded', 'failed-and-notified', 'failed'].includes(runs[1]?.state.status ?? ''),
        60_000,
      )
      const run2 = bothRuns.find((record) => record.runId !== run1?.runId)
      expect(
        run2?.state.status,
        `failure: ${JSON.stringify(run2?.state.failure)} · log: ${JSON.stringify(run2?.state.log)}`,
      ).toBe('succeeded')

      // PROOF the run acted on the DRIFTED page: the run closed its tab when it
      // ended (decision 062), so the same address is opened here and shows the
      // drift marker the fixture's own rewriter adds (fixtures/src/drift.ts)
      // and the relabelled button. Without this the fallback assertions below
      // could pass against a page that never drifted.
      expect(extensionSession.context.pages().filter((page) => page.url().startsWith(`${origin}/statements`))).toHaveLength(0)
      const run2Tab = await extensionSession.context.newPage()
      await run2Tab.goto(`${origin}/statements`)
      await expect(run2Tab.locator('[data-drift="moved-controls"]')).toBeVisible({ timeout: 20_000 })
      await expect(run2Tab.locator('#search-button')).toHaveText('Find')
      await run2Tab.close()

      // THE FALLBACK WARNING PATH (task 5.1): the primary role locator no
      // longer matches (the drifted button reads "Find"), the ranked list's
      // next candidate (`attr:id=search-button` — ids survive the drift) does.
      // The interpreter logs the fallback locator, upgrades the step to
      // `warned` and the run still completes (packages/interpreter machine.ts
      // resolveTarget: `fallback locator "<x>" matched (position N of M); the
      // primary locators no longer match.`).
      const run2Click = run2?.state.log.find((entry) => entry.stepId === clickStep?.id)
      expect(run2Click?.status).toBe('warned')
      expect(run2Click?.locatorMatched).toBe('attr:id=search-button')
      const warnings = run2Click?.warnings ?? []
      expect(
        warnings.join(' '),
        `click step warnings: ${JSON.stringify(warnings)}`,
      ).toContain('fallback locator "attr:id=search-button" matched')
      expect(warnings.join(' ')).toContain('the primary locators no longer match')

      // The runs' outbox entries carry verdicts, not page data (checked again
      // with real values in the 5.3 test).
      const outbox = (await readStorage<unknown[]>(panel, STORAGE_KEYS.resultOutbox)) ?? []
      expect(outbox.some((entry) => JSON.stringify(entry).includes('summary'))).toBe(true)
    } finally {
      await portal.close()
    }
  })

  /**
   * Task 5.2a: sign-in DURING a recording. The recording starts on the
   * signed-out portal's sign-in page → capture suspends (design decision
   * 10). The user signs in THROUGH THE PAGE with the recording still live,
   * the next captured action implicitly resumes capture on the signed-in
   * page, and nothing from the sign-in pages is ever stored. The draft
   * created afterwards must START with the sign-in check.
   */
  test('sign-in during recording suspends capture, stores nothing from the sign-in pages, and the draft starts with the sign-in check', async ({
    runnerExtension: extensionSession,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extensionSession.context, extensionSession.extensionId)
    const portalPage = await extensionSession.context.newPage()
    // Signed OUT: the portal shows its sign-in page.
    await portalPage.goto(origin)
    await expect(portalPage).toHaveURL(/\/signin$/)

    await startRecording(panel, portalPage, extensionSession, 'Statement fetch')

    // Fresh load of the sign-in page so the just-registered capture scripts
    // inject (file header), then the suspension settles.
    await portalPage.goto(`${origin}/signin`)
    const suspended = await pollFor<RecorderSessionMirror | null>(
      'the session suspending on the sign-in page',
      () => readRecorderSession(panel),
      (session) => session?.status === 'suspended-sign-in',
      30_000,
    )
    expect(suspended?.status).toBe('suspended-sign-in')

    // The panel shows the dictated paused state (design decision 10's UI).
    await expect(
      panel.locator('.recorder-live[data-recorder-status="suspended-sign-in"]'),
    ).toBeVisible({ timeout: 20_000 })
    await expect(
      panel.getByText('Capture paused — the portal is showing a sign-in page'),
    ).toBeVisible()
    // The badge stays REC but its title names the pause (session.ts).
    await pollFor<string>('the REC badge', () => readBadgeText(extensionSession.context), (text) => text === 'REC')
    const badgeTitle = await readBadgeTitle(extensionSession.context)
    expect(badgeTitle).toContain('paused for sign-in')

    // Sign in THROUGH THE PAGE with the recording still live: real fills on
    // the real password field. Capture is suspended — these events are
    // dropped whole (the password path's real-page cover, see the 5.2 note).
    await fillPortalSignIn(portalPage)
    await expect(portalPage).toHaveURL(/\/statements$/)
    expect(await readRecorderSession(panel)).not.toBeNull()

    // One captured action on the signed-in page = the implicit resume
    // (recorder/session.ts recordAction: an ARRIVING action while suspended
    // proves capture is live again; its page becomes postSignInUrl).
    // Click-only keeps the scenario minimal — the select's masked-value
    // path has its own test below (5.3).
    await portalPage.click('#search-button')
    const resumed = await pollFor<RecorderSessionMirror | null>(
      'the implicit resume on the first post-sign-in action',
      () => readRecorderSession(panel),
      (session) => session?.status === 'recording' && session.postSignInUrl !== undefined,
      30_000,
    )
    expect(resumed?.postSignInUrl).toContain('/statements')
    expect(resumed?.postSignInUrl).not.toContain('/signin')

    const workflowId = await stopRecording(panel, extensionSession)

    // The saved recording: suspension recorded, landing page recorded,
    // NOTHING from the sign-in flow.
    const doc = (await readRecordings(panel))[workflowId]
    expect(doc?.signInSuspended).toBe(true)
    expect(doc?.postSignInUrl).toBe(resumed?.postSignInUrl)
    expect(doc?.postSignInTitle).toBe('Statements')
    for (const step of doc?.steps ?? []) {
      expect(step.capture.url, `step ${step.id}`).not.toContain('/signin')
    }
    expect(doc?.steps.some((step) => step.type === 'type'), 'no typed step survived').toBe(false)
    expect(JSON.stringify(doc)).not.toContain('"demo"')

    // Whole-storage scan: the typed password appears NOWHERE.
    const all = await readAllStorage(panel)
    expect(JSON.stringify(all)).not.toContain('hunter2')

    // Create draft → the FIRST step is the sign-in check.
    const row = panel.locator('.recording-row', { hasText: 'Statement fetch' })
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.getByRole('button', { name: 'Create draft' }).click()
    await expect(row.getByText('Draft version created', { exact: false })).toBeVisible({
      timeout: 20_000,
    })
    const draftRecord = await pollFor<DraftWorkflowStoreMirror>(
      'the draft version in the workflow store',
      async () => (await readStorage<DraftWorkflowStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
      (store) => store[workflowId]?.versions?.['1']?.doc !== undefined,
    )
    const draftSteps = draftRecord[workflowId]?.versions?.['1']?.doc?.steps ?? []
    expect(draftSteps[0]?.id).toBe('sign-in-check')
    expect(draftSteps[0]?.type).toBe('navigate')
    expect(draftSteps[0]?.onFail).toBe('request_sign_in')
    expect(draftSteps[0]?.url).toBe(doc?.postSignInUrl)
  })

  /**
   * Task 5.2 (the password FIELD path): typing into a sensitive field on a
   * NON-sign-in page must produce no step, no mapping entry, and no stored
   * value anywhere.
   *
   * Why the fixture host works now: the statements page carries a small
   * "Security settings" section with a text input marked
   * `autocomplete="new-password"` — sensitive per recorder/a11y.ts
   * `isSensitiveField` (any password-autocomplete token), but NOT a sign-in
   * signal (content/inpageCore.ts `hasSignInSignalInDocument` hints are
   * current-password/username/email only, and the input is not
   * type=password), so capture stays live on the page and the session's
   * sensitive drop (recordAction → 'sensitive') is the path exercised —
   * unlike /signin, where the sign-in suspension pre-empts it (that other
   * half is pinned live by the 5.2a test above).
   */
  test('typing into a password field on a non-sign-in page stores no step and no value', async ({
    runnerExtension: extensionSession,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extensionSession.context, extensionSession.extensionId)
    const portalPage = await extensionSession.context.newPage()
    await portalPage.goto(origin)
    await fillPortalSignIn(portalPage)
    await expect(portalPage).toHaveURL(/\/statements$/)

    await startRecording(panel, portalPage, extensionSession, 'Monthly statement')

    // Fresh document load = deterministic injection point for the
    // just-registered capture scripts (file header), then REAL input: the
    // distinctive secret into the sensitive field, plus one normal
    // non-sensitive click (which also blurs the field, finalizing its type
    // action — the drop candidate).
    await portalPage.goto(`${origin}/statements`)
    const SECRET = 'pin-e2e-secret-7420'
    await portalPage.fill('#card-pin', SECRET)
    await portalPage.click('#search-button')

    // The non-sensitive click made it through the pipeline…
    const live = await pollFor<RecorderSessionMirror | null>(
      'the captured click step',
      () => readRecorderSession(panel),
      (session) => session !== null && session.steps.some((step) => step.type === 'click'),
      30_000,
    )
    // …while the sensitive typing produced no step at all.
    expect(live?.steps.some((step) => step.type === 'type'), 'no type step for the sensitive field').toBe(false)

    const workflowId = await stopRecording(panel, extensionSession)

    // The saved recording: no step targets the field (its locators carry its
    // id/label), no typed step survived, and the surrounding click did.
    const doc = (await readRecordings(panel))[workflowId]
    expect(JSON.stringify(doc), 'no step for the sensitive field').not.toContain('card-pin')
    expect(JSON.stringify(doc), 'the field\'s label in no locator').not.toContain('Verification PIN')
    expect(doc?.steps.some((step) => step.type === 'type'), 'no typed step survived').toBe(false)
    expect(doc?.steps.some((step) => step.type === 'click'), 'the non-sensitive click recorded').toBe(true)

    // The device-only mapping store: no entry carries the secret.
    const mappings = await readMappings(panel)
    for (const record of Object.values(mappings)) {
      for (const entry of Object.values(record)) {
        expect(entry?.value, 'the secret in the mapping store').not.toBe(SECRET)
      }
    }
    // Whole-storage scan: the typed secret appears NOWHERE.
    const all = await readAllStorage(panel)
    expect(JSON.stringify(all)).not.toContain(SECRET)
  })

  /**
   * Task 4.1/5.1 straight path: stop, then Replay via the RecordingsSection
   * — no review detour, no approval detour. Kept as a permanent regression
   * guard for the TWO product bugs an earlier build stacked here (both
   * fixed; the original test.fail pin documented them):
   *
   * 1. host/replay.ts `replayStep` applied its documented default — "an
   *    acting step that recorded no `effect` takes the capture answer
   *    ('read')" — only under `capture.effect === 'read'`, but
   *    recorder/session.ts `buildActionStep` stores NO `capture.effect` on
   *    acting steps unless the money wording locked them → the rebuilt run
   *    document failed startRun validation with EFFECT_MISSING and the row
   *    reported "The replay was refused", with no run ever enqueued. The
   *    default now applies to the ABSENT effect (writes and money locks are
   *    refused upstream by `refuseNonReadOnly`, task 4.2).
   * 2. Nothing registered the run-time in-page adapter for a
   *    recorded-but-never-approved origin (`ensureInpageRegistration` ran
   *    only from approve-version and the startup re-assert) → the run died
   *    at "page-ready … got no reply within 30000ms". The recorder-replay
   *    handler now registers the in-page pair for the recording's domains
   *    (the approve path's helper and origin-pair convention) BEFORE the
   *    run is enqueued.
   */
  test('a freshly stopped recording replays from the RecordingsSection without any review step', async ({
    runnerExtension: extensionSession,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extensionSession.context, extensionSession.extensionId)
    const portalPage = await extensionSession.context.newPage()
    await portalPage.goto(origin)
    await fillPortalSignIn(portalPage)
    await expect(portalPage).toHaveURL(/\/statements$/)

    await startRecording(panel, portalPage, extensionSession, 'Monthly statement')
    await portalPage.goto(`${origin}/statements`)
    await portalPage.click('#search-button')
    await pollFor<RecorderSessionMirror | null>(
      'the captured click step',
      () => readRecorderSession(panel),
      (session) => session !== null && session.steps.some((step) => step.type === 'click'),
      30_000,
    )
    const workflowId = await stopRecording(panel, extensionSession)

    // The intended task-4.1 path: straight from the recording row, no review
    // detour. "Replay run accepted." proves the effect default held (no
    // EFFECT_MISSING refusal); the run reaching `succeeded` proves the
    // in-page registration held (no page-ready dead run).
    const row = panel.locator('.recording-row', { hasText: 'Monthly statement' })
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.getByRole('button', { name: 'Replay', exact: true }).click()
    await expect(row.getByText('Replay run accepted.', { exact: false })).toBeVisible({
      timeout: 15_000,
    })
    const runs = await pollFor<ReplayHistoryRecord[]>(
      'the fresh recording\'s replay run reaching a terminal state',
      () => readReplayRuns(panel, workflowId),
      (runs) => runs.length === 1 && ['succeeded', 'failed-and-notified', 'failed'].includes(runs[0]?.state.status ?? ''),
      60_000,
    )
    expect(
      runs[0]?.state.status,
      `failure: ${JSON.stringify(runs[0]?.state.failure)} · log: ${JSON.stringify(runs[0]?.state.log)}`,
    ).toBe('succeeded')
  })

  /**
   * Task 5.3 (masking): a captured value must be stored ONLY as a `{{…}}`
   * placeholder in the recording doc, its raw value ONLY in the device-only
   * `recorderMappings` store — and a sync push attempt must leave it in no
   * other storage key (the honest cheap version from the task).
   *
   * REGRESSION pin (was a test.fail product-bug pin): stopping a recording
   * containing a SELECT action once refused with "The recording does not
   * validate: LOCATOR_UNKNOWN … unknown locator \"text=All months January
   * 2026 …\"". Root cause, two ends of one contract disagreeing: the
   * capture's `textCandidate` emits the <select>'s raw `textContent`
   * (pretty-printed <option> markup → NEWLINES, 200-char capped), while the
   * schema's `LOCATOR_PATTERNS.text` lacked the interpreter resolver's
   * dotall `s` flag — so only the schema layer rejected the candidate the
   * interpreter accepts. The schema now mirrors the resolver exactly (the
   * parity rule documented in schema.ts), Stop validates the recording, and
   * the masking assertions below hold.
   */
  test('a captured select value is stored masked, its raw value only in the device-only mapping store', async ({
    runnerExtension: extensionSession,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extensionSession.context, extensionSession.extensionId)
    const portalPage = await extensionSession.context.newPage()
    await portalPage.goto(origin)
    await fillPortalSignIn(portalPage)
    await expect(portalPage).toHaveURL(/\/statements$/)

    await startRecording(panel, portalPage, extensionSession, 'Monthly statement')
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

    const workflowId = await stopRecording(panel, extensionSession)

    // The recording doc: the value is a placeholder, the raw string is not
    // in the doc, and every page a step happened on is a signed-in page.
    const doc = (await readRecordings(panel))[workflowId]
    const selectStep = doc?.steps.find((step) => step.type === 'select')
    expect(selectStep?.value).toBe('{{v1}}')
    expect(JSON.stringify(doc)).not.toContain(MONTH)

    // The device-only mapping store holds exactly the captured value.
    const mappings = await readMappings(panel)
    expect(mappings[workflowId]?.['v1']).toEqual({ value: MONTH, type: 'month' })

    // No export/sync path reads the mapping store: attempt a sync push
    // (unpaired device → the attempt is skipped), then scan the WHOLE
    // storage — the raw value appears in no key other than
    // `recorderMappings`, and the outbox/workflow stores carry none.
    await panelRequest(panel, { type: 'sync-now' })
    const all = await readAllStorage(panel)
    expect(keysContaining(all, MONTH), JSON.stringify(Object.keys(all))).toEqual([])
    // Guard against asserting emptiness on an empty mapping store.
    expect(JSON.stringify(all['recorderMappings'])).toContain(MONTH)
    expect(JSON.stringify(all[STORAGE_KEYS.resultOutbox] ?? [])).not.toContain(MONTH)
    expect(JSON.stringify(all[STORAGE_KEYS.workflows] ?? {})).not.toContain(MONTH)
  })

  /**
   * Task 5.4 — "Re-author one soak workflow from a fixture-portal recording
   * as the pipeline proof" — against `workflows/soak/soak-monthly-statement.json`
   * (the hand-authored skeleton: entry navigate → documents navigate →
   * assert text=Statements → download text=Download, with a `month` input).
   *
   * THE HONEST BOUNDARY: the REAL soak re-authoring on the target sites is
   * task 10.1's job (the skeleton's domains are placeholders until then).
   * This test proves the PIPELINE on the fixture portal: record the
   * statement-fetch-shaped flow → the draft re-authors the soak SHAPE as
   * recorded reality, and the capture's ranked candidates + a11y context
   * hand the pilot exactly the materials the soak author wrote by hand.
   *
   * What the pilot must still hand-edit to turn THIS draft into the soak
   * version (stated honestly — the inspect view shows recording and draft
   * side by side for exactly this):
   * - the domain swap `portal.e2e.test` → `billing.example.invalid` (and the
   *   step URLs carry this fixture's EPHEMERAL port — real sites have none);
   * - rename to the soak's name/id and attach its schedule trigger (a draft
   *   carries no trigger — it replays on demand);
   * - the recorded Download CLICK must become a `download` step: the
   *   recorder captures no download steps and synthesizes none of the soak's
   *   result checks — `saveAs: "Statements/statement-{{month}}.pdf"` and
   *   `expect { mime, minBytes }` are hand work, as is the soak's assert
   *   step (the recorder's page expectations are synthesized minimal forms);
   * - the entry step's `onFail: 'request_sign_in'` is only synthesized when
   *   the recording OBSERVED a sign-in suspension (this flow was signed in),
   *   while the soak declares it deliberately;
   * - input policy: the recorded `2026-03` rides in as the select step's
   *   inline constant while the declared `month` input waits for the pilot's
   *   placeholder wiring; the soak's `default: "previous_month"` is the
   *   deliberate time-relative choice to hand-set.
   *
   * Flow: signed-in entry (deterministic — no sign-in preamble in the
   * draft), the fixture has no nav-link element on signed-in pages (the
   * header is brand + sign-out), so the recorded entry navigation is the
   * portal root's redirect to /statements — the capture synthesizes the
   * navigate step from the first action's landed URL, the same shape as the
   * soak's entry navigate. Then the month select (the masking path) and the
   * Download control (the soak author's `text=Download`).
   */
  test('5.4 pipeline proof: re-authoring the monthly-statement soak shape from a recording', async ({
    runnerExtension: extensionSession,
    portal,
  }) => {
    const origin = portalUrl(portal)
    const panel = await openSidePanel(extensionSession.context, extensionSession.extensionId)
    const portalPage = await extensionSession.context.newPage()
    await portalPage.goto(origin) // signed-out portal → /signin
    await fillPortalSignIn(portalPage)
    await expect(portalPage).toHaveURL(/\/statements$/)

    await startRecording(panel, portalPage, extensionSession, 'Monthly statement soak shape')

    // Entry navigation + REAL input: the month select (masked, task 2.7)
    // and the Download control (the soak's final step target). Playwright
    // hijacks the statement download; the page (and capture) stay put.
    await portalPage.goto(`${origin}/`)
    const MONTH = '2026-03' // an ISO month → mask type 'month' (recorder/mask.ts)
    await portalPage.selectOption('#month-filter', MONTH)
    await portalPage.locator('tr[data-month="2026-03"] a').click()

    const live = await pollFor<RecorderSessionMirror | null>(
      'the captured select and click steps',
      () => readRecorderSession(panel),
      (session) =>
        session !== null &&
        session.steps.some((step) => step.type === 'select') &&
        session.steps.some((step) => step.type === 'click'),
      30_000,
    )
    const liveSelect = live?.steps.find((step) => step.type === 'select')
    expect(liveSelect?.value).toBe('{{v1}}')

    const workflowId = await stopRecording(panel, extensionSession)
    await portalPage.close()

    // Mark the select value as the changing `month` input (task 2.8) — the
    // review screen's own `recorder-update-step` message — so the draft
    // declares the month input the soak skeleton declares.
    const doc = (await readRecordings(panel))[workflowId]
    const selectStep = doc?.steps.find((step) => step.type === 'select')
    const downloadStep = doc?.steps.find((step) => step.type === 'click')
    const marked = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'recorder-update-step',
      workflowId,
      stepId: selectStep?.id,
      update: { markInput: { name: 'month', type: 'month' } },
    })
    expect(marked?.ok, JSON.stringify(marked)).toBe(true)

    /* -------------------------------------------------------------- */
    /* The STORED recording: the soak author's locator is in the        */
    /* ranked candidates, with the row-scope proposal for its           */
    /* ambiguity and the a11y context the inspect view shows.           */
    /* -------------------------------------------------------------- */
    const downloadCandidates = downloadStep?.capture.locators ?? []
    // Ranked first = the SEMANTIC form (role + accessible name)…
    expect(downloadCandidates[0]?.locator).toBe('role=link[name=Download]')
    // …ambiguous on this page (twelve month rows)…
    expect(downloadCandidates[0]?.matches).toBeGreaterThan(1)
    // …with the capture's within proposal naming the row that
    // disambiguates it (task 2.3a — the hand-finisher's scope).
    expect(downloadCandidates[0]?.within).toBe('attr:data-month=2026-03')
    // And among the candidates sits the soak author's exact hand-written
    // locator (`target.locators: ["text=Download", …]`).
    expect(downloadCandidates.map((candidate) => candidate.locator)).toContain('text=Download')
    // The inspect view's raw materials: per-element a11y context.
    expect(downloadStep?.capture.a11y?.role).toBe('link')
    expect(downloadStep?.capture.a11y?.name).toBe('Download')
    expect(downloadStep?.capture.a11y?.nearbyText ?? []).toContain('March 2026')
    // The select's candidates rank the month control's semantic form first.
    expect(selectStep?.target?.locators?.[0]).toBe('role=combobox[name=Month]')
    // The marking landed on the stored recording.
    const markedDoc = (await readRecordings(panel))[workflowId]
    expect(markedDoc?.inputs.month).toEqual({ type: 'month' })
    expect(
      markedDoc?.steps.find((step) => step.type === 'select')?.capture.valueInput,
    ).toBe('month')

    /* -------------------------------------------------------------- */
    /* The DRAFT re-authors the soak shape as recorded reality.         */
    /* -------------------------------------------------------------- */
    const row = panel.locator('.recording-row', { hasText: 'Monthly statement soak shape' })
    await expect(row).toBeVisible({ timeout: 20_000 })
    await row.getByRole('button', { name: 'Create draft' }).click()
    await expect(row.getByText('Draft version created', { exact: false })).toBeVisible({
      timeout: 20_000,
    })
    const draftStore = await pollFor<SoakDraftStoreMirror>(
      'the draft version in the workflow store',
      async () => (await readStorage<SoakDraftStoreMirror>(panel, STORAGE_KEYS.workflows)) ?? {},
      (store) => store[workflowId]?.versions?.['1']?.doc !== undefined,
    )
    const draftDoc = draftStore[workflowId]?.versions?.['1']?.doc
    expect(draftDoc).toBeDefined()

    // It validates — the one validator (the creation path already ran it;
    // asserting it here is the direct "the stored doc parses and validates"
    // proof the task asks for).
    const validation = validateWorkflow(draftDoc)
    expect(
      validation.ok,
      `draft validation: ${JSON.stringify(validation.ok ? [] : validation.errors)}`,
    ).toBe(true)

    // The soak skeleton's document shape.
    expect(draftDoc?.kind).toBe('fetch')
    expect(draftDoc?.schema).toBe('1.0')
    expect(draftDoc?.permissions?.writes).toBe(false)
    expect(draftDoc?.permissions?.domains).toEqual(['portal.e2e.test'])
    // The soak's `month` input, declared with its type from the marking.
    expect(draftDoc?.inputs?.month).toEqual({ type: 'month' })

    // THE SHAPE: opens with the recorded entry navigation, carries the
    // mid-flow month action, ends at the Download control. Signed-in path →
    // no sign-in-check preamble anywhere.
    const steps = draftDoc?.steps ?? []
    expect(steps.length).toBe(3)
    expect(steps[0]?.type).toBe('navigate')
    expect(steps[0]?.url).toContain('/statements')
    // The captured page title is the soak author's page expectation
    // (`assert { expect: text=Statements }` in the skeleton).
    expect(steps[0]?.expect?.textVisible).toBe('Statements')
    for (const step of steps) {
      expect(step?.onFail, `step ${step?.id}`).toBeUndefined()
    }
    const draftSelect = steps.find((step) => step?.type === 'select')
    expect(draftSelect?.target?.locators?.[0]).toBe('role=combobox[name=Month]')
    // The recorded constant rode in through the device-only mapping store
    // (unmarked for inlining — the declared `month` input awaits the
    // pilot's wiring, see the hand-finishing delta above).
    expect(draftSelect?.value).toBe(MONTH)
    expect(draftSelect?.expect?.fieldEquals).toBe(MONTH)
    const lastStep = steps.at(-1)
    expect(lastStep?.type).toBe('click')
    expect(lastStep?.target?.locators).toContain('text=Download')
    expect(lastStep?.target?.locators).toContain('role=link[name=Download]')
    expect(lastStep?.effect).toBe('read')

    /* -------------------------------------------------------------- */
    /* The proof artifact (inspectable after the run, like the runner   */
    /* spec's golden-path.workflow.json). Pinned to the shared          */
    /* `test-results/recorder-soak-proof/` folder (not the test's own   */
    /* output dir) at the task's exact path; note Playwright wipes      */
    /* `test-results/` at the start of every run, so the artifact      */
    /* lives until the next `playwright test` invocation — the same    */
    /* lifecycle as every other test-results artifact.                  */
    /* -------------------------------------------------------------- */
    const e2eDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..') // e2e/tests → e2e
    const artifactDir = path.join(e2eDir, 'test-results', 'recorder-soak-proof')
    mkdirSync(artifactDir, { recursive: true })
    writeFileSync(
      path.join(artifactDir, 'soak-monthly-statement.from-recording.json'),
      JSON.stringify(draftDoc, null, 2),
    )
  })
})
