import type { BrowserContext, Page } from 'playwright'

import type { WorkflowDocument } from '@bwa/workflow-schema'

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
  E2E_DOMAIN,
  STORAGE_KEYS,
  approveViaBackground,
  fillPortalSignIn,
  importViaBackground,
  openSidePanel,
  panelRequest,
  pollFor,
  readAlarms,
  readStorage,
  validateWorkflowAgainstSchema,
  type RunHistoryRecord,
} from '../support/runner.js'

/**
 * The repair flow, end to end in a real headless Chromium with the REAL
 * apps/extension build and a SCRIPTED provider (add-repair-flow task 4.2),
 * against the fixture portal's statements-page drift variants (task 4.1):
 *
 *   1. RENAMED CLASS (`?drift=class`): a run whose Search click carries only
 *      the recorded class locator WAITS `ask-human`/`page-changed` (kind
 *      `not-found`) instead of failing — tab kept, masked snapshot + restart
 *      context stored — and the panel's Pending-questions row offers Repair.
 *      The scripted provider answers with a FULL version+1 document whose
 *      locator list gains `role=button[name="Search"]`; the mechanical
 *      self-apply gate PASSES (the new locator resolves uniquely on the live
 *      drifted page with the SAME role and name as the recorded click),
 *      "Apply repair" works, and the assertions follow the acceptance list:
 *      the repaired version's provenance is `{ source: 'repair',
 *      autoApplied: true }`, it becomes the active version, the autonomy
 *      ladder drops with reason `repair-self-applied`, a `repair-applied`
 *      device notice and a `repair` change-log entry land, and the
 *      occurrence RESTARTS from step one (fresh run id) and SUCCEEDS against
 *      the drifted page.
 *   2. RENAMED BUTTON (`?drift=button`): the honest scripted fix proposes
 *      `role=button[name="Find"]` — the live element's accessible name no
 *      longer matches the old name, so the gate REFUSES the self-apply and
 *      the proposal pane shows the reason with "Review and approve" (no
 *      Apply button). Approving through the REAL approval screen lands
 *      provenance `{ source: 'repair' }` with NO autoApplied stamp and
 *      restarts the occurrence, which succeeds against the drifted page.
 *   3. TWO FAILED REPAIRS (`?drift=class`): the scripted fix is a wrong
 *      guess (a class name that matches nothing), so each accepted repair
 *      (approved draft, route B) restarts a run that fails page-changed at
 *      the SAME step again. After the second failure the chronic counter
 *      (`repairFailures === 2`) pauses the schedule with
 *      `pausedReason: 'repair-exhausted'`, posts the repair-exhausted
 *      "record the job again" device notice and change-logs the pause. The
 *      first repair cycle drives the full panel UI; the second uses the same
 *      real protocol messages directly.
 *
 * THE SCRIPTED PROVIDER (support/fakeAnthropic.ts) is the drafting spec's
 * fake: the REAL `drafting/anthropic.ts` provider talks to it at its real
 * origin via the launch's host-resolver mapping, so the request shape, key
 * flow and turn loop are the real code. Every scripted reply is a FULL
 * valid document built from the STORED active document by changing ONLY the
 * failed step's locators (plus version+1 and a changeNote) — exactly what
 * the repair contract screens on the device. The key is stored through the
 * REAL `drafting-configure-key` handler (the handler the key form posts;
 * the form's UI path is pinned by the drafting spec) and the route choice,
 * Start/Apply/Approve buttons are driven through the REAL panel UI.
 *
 * THE TWO-VERSION SETUP (scenarios 1–2): version 1 is authored against the
 * UNdrifted page and run once — the successful click records the matched
 * role/name in run history, the self-apply gate's step-log source for the
 * OLD target (design decision 4). The page then "changes": version 2 is the
 * SAME flow re-recorded against the drifted copy (the runner's read-through
 * doc cache pins a started version's document, so the changed page ships as
 * a NEW version — approve it, and the next run fails page-changed).
 *
 * THE TRIGGER-LESS CHRONIC WORKFLOW (scenario 3): the schedule that the
 * chronic pause flips is created through the REAL `schedule-version` click
 * (the schedules-store entry exists whether or not the document declares a
 * cron), and the document deliberately declares NO trigger: chrome.storage
 * serialises objects with sorted keys while the self-apply gate compares
 * the unchanged parts with an order-sensitive JSON-stringify equality, so a
 * stored doc WITH a trigger would trip the gate's "changed the trigger"
 * refusal before the honest locator verdict this scenario needs to show.
 */

/* ------------------------------------------------------------------ */
/* Structural mirrors (lib/stores.ts + repair/*, pinned by use)         */
/* ------------------------------------------------------------------ */

interface ProvenanceMirror {
  source: string
  route?: string
  autoApplied?: boolean
}

interface WorkflowRecordMirror {
  id: string
  name: string
  activeVersion?: number
  /** add-repair-flow task 3.4: the consecutive failed-repair counter. */
  repairFailures?: number
  versions: Record<string, { doc?: WorkflowDocument; provenance?: ProvenanceMirror }>
  approvals: Record<string, unknown>
  changeLog: Array<{ at: string; kind: string; version?: number; detail?: string }>
}

interface ScheduleEntryMirror {
  version: number
  paused?: boolean
  pausedReason?: string
}

/** One failure-time repair snapshot (repair/snapshots.ts). */
interface RepairSnapshotMirror {
  workflowId: string
  stepId: string
  kind: string
  url: string
  snapshot: string
}

/** One waiting run's restart context (repair/runs.ts). */
interface RepairRunContextMirror {
  runId: string
  workflowId: string
  stepId: string
  kind: string
  trigger: string
  versionAtFailure: number
}

/** One persisted repair session (repair/session.ts) — the stored slice. */
interface RepairSessionMirror {
  runId: string
  workflowId: string
  stepId: string
  kind: string
  provider: string
  status: string
  lastProposal?: {
    version: number
    baselineVersion: number
    scopeWidened: boolean
    selfApply: { ok: boolean; reason?: string }
  }
}

/** What the last ACCEPTED repair fixed (repair/runs.ts) — the chronic reference. */
interface RepairFixedMirror {
  stepId: string
  version: number
}

interface DeviceNoticeMirror {
  id: string
  kind: string
  workflowId: string
  workflowName: string
  text: string
}

interface AutonomyStoreMirror {
  states: Record<string, { level: number; reason?: string }>
  events: Record<string, Array<{ at: string; kind: string; from: number; to: number; reason?: string }>>
}

/** The run failure with the add-repair-flow classification field. */
interface PageChangedFailureMirror {
  code?: string
  stepId?: string
  message?: string
  pageChanged?: string
}

/* ------------------------------------------------------------------ */
/* Storage readers (chrome.storage.local through an extension page)     */
/* ------------------------------------------------------------------ */

async function readWorkflowStore(panel: Page): Promise<Record<string, WorkflowRecordMirror>> {
  return (await readStorage<Record<string, WorkflowRecordMirror>>(panel, STORAGE_KEYS.workflows)) ?? {}
}

async function readRepairMap<T>(panel: Page, key: string): Promise<Record<string, T>> {
  return (await readStorage<Record<string, T>>(panel, key)) ?? {}
}

async function readSchedules(panel: Page): Promise<Record<string, ScheduleEntryMirror>> {
  return (await readStorage<Record<string, ScheduleEntryMirror>>(panel, 'schedules')) ?? {}
}

async function readDeviceNotices(panel: Page): Promise<DeviceNoticeMirror[]> {
  return (await readStorage<DeviceNoticeMirror[]>(panel, 'deviceNotices')) ?? []
}

/* ------------------------------------------------------------------ */
/* The under-test document and the scripted provider replies            */
/* ------------------------------------------------------------------ */

interface StatementsDocOptions {
  id: string
  name: string
  version: number
  /** The navigate path — the plain page or a drifted copy (`/statements?drift=…`). */
  navigatePath: string
  /** The Search click's locator list (fallback order). */
  clickLocators: string[]
}

/**
 * The statements under-test shape: navigate (the drifted or plain page),
 * the month select (its `#month-filter` id survives every drift variant)
 * and the Search click — whose recorded locator is what the drift breaks.
 * The click's `expect` names the table CAPTION, which no drift variant
 * touches, so the only thing that can fail is the target itself.
 */
function statementsWorkflowDoc(origin: string, opts: StatementsDocOptions): WorkflowDocument {
  return validateWorkflowAgainstSchema({
    id: opts.id,
    schema: '1.0',
    version: opts.version,
    name: opts.name,
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    steps: [
      { id: 'n1', type: 'navigate', url: `${origin}${opts.navigatePath}`, expect: { textVisible: 'Month' } },
      {
        id: 's2',
        type: 'select',
        effect: 'read',
        target: { locators: ['css=#month-filter'] },
        value: '2026-03',
        expect: { fieldEquals: '2026-03' },
      },
      {
        id: 's3',
        type: 'click',
        effect: 'read',
        target: { locators: opts.clickLocators },
        expect: { textVisible: 'Monthly statements' },
      },
    ],
  })
}

/**
 * ONE scripted model reply (the shared fenced-JSON answer format): a FULL
 * revised document built from the ACTIVE document by changing ONLY the
 * failed step's locators — version+1, same id, a changeNote — exactly the
 * contract `checkRepairAnswer` screens on the device.
 */
function repairedAnswer(activeDoc: WorkflowDocument, stepId: string, locators: string[], changeNote: string): string {
  const doc = JSON.parse(JSON.stringify(activeDoc)) as WorkflowDocument
  doc.version = activeDoc.version + 1
  doc.changeNote = changeNote
  const step = doc.steps.find((candidate) => candidate.id === stepId) as unknown as
    | { target?: { locators?: string[] } }
    | undefined
  if (step?.target?.locators === undefined) {
    throw new Error(`step "${stepId}" carries no target.locators to repair`)
  }
  step.target.locators = locators
  return '```json\n' + JSON.stringify({ workflow: doc, questions: [] }, null, 2) + '\n```'
}

/* ------------------------------------------------------------------ */
/* Flow helpers                                                         */
/* ------------------------------------------------------------------ */

/** Pre-authenticates the BROWSER PROFILE (the drafting spec's pattern): the runs' automation tabs share the session cookie. */
async function signInForRunTabs(context: BrowserContext, origin: string): Promise<void> {
  const page = await context.newPage()
  await page.goto(`${origin}/signin`)
  await fillPortalSignIn(page)
  await page.waitForURL('**/statements')
  await page.close()
}

/**
 * Route B plumbing: store the Anthropic key and acknowledge the own-AI
 * disclosure through the REAL handlers the key form posts. The repair view
 * enables its "Anthropic key" route from the stored key; the e2e build's
 * manifest grants the provider origin at install (see fakeAnthropic.ts).
 */
async function configureAnthropicRoute(panel: Page): Promise<void> {
  const keyReply = await panelRequest<{ ok: boolean; originGranted?: boolean; error?: string }>(panel, {
    type: 'drafting-configure-key',
    provider: 'anthropic',
    apiKey: FAKE_API_KEY,
    model: FAKE_TESTED_MODEL,
  })
  expect(keyReply?.ok, keyReply?.error).toBe(true)
  expect(keyReply?.originGranted, 'the e2e build grants the provider origin at install').toBe(true)
  const ack = await panelRequest<{ ok: boolean }>(panel, { type: 'drafting-ack-disclosure' })
  expect(ack?.ok).toBe(true)
}

/** Runs the workflow on demand through the REAL handler; returns the run id. */
async function runOnDemand(panel: Page, workflowId: string): Promise<string> {
  const reply = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, {
    type: 'run-on-demand',
    workflowId,
  })
  expect(reply.ok, reply.error).toBe(true)
  const runId = reply.runId ?? ''
  expect(runId, 'run-on-demand returned a run id').not.toBe('')
  return runId
}

/** Whether a history record is a page-changed WAIT (the repair flow's entry point). */
function waitingPageChanged(record: RunHistoryRecord): boolean {
  return record.state.status === 'ask-human' && record.state.waiting?.reason === 'page-changed'
}

/**
 * The FIRST history record matching, excluding known run ids — the poll
 * shape the runner specs use (eventually-consistent device storage).
 */
async function waitForRunState(
  panel: Page,
  description: string,
  workflowId: string,
  match: (record: RunHistoryRecord) => boolean,
  excludeRunIds: ReadonlySet<string> = new Set<string>(),
): Promise<RunHistoryRecord> {
  return (await pollFor<RunHistoryRecord | undefined>(
    description,
    async () =>
      ((await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []).find(
        (record) => record.workflowId === workflowId && !excludeRunIds.has(record.runId) && match(record),
      ),
    (found) => found !== undefined,
    90_000,
  )) as RunHistoryRecord
}

/** The plain-language failure hint the panel's repair row renders for `not-found`. */
const NOT_FOUND_HINT = 'The page changed: the target is gone from the page.'

/**
 * Opens the repair view for one waiting run from the REAL panel UI (the
 * Pending-questions row's Repair action) and selects the stored Anthropic
 * key as the route.
 */
async function openRepairViewViaUi(panel: Page, workflowName: string): Promise<void> {
  const questionCard = panel.locator('.question-card', { hasText: workflowName })
  await expect(questionCard).toBeVisible({ timeout: 15_000 })
  await expect(questionCard.locator('.chip')).toHaveText('page changed')
  await questionCard.getByRole('button', { name: 'Repair' }).click()
  const setupPane = panel.locator('section[aria-label="Repair a broken step"]')
  await expect(setupPane).toBeVisible({ timeout: 20_000 })
  const anthropicRadio = setupPane.locator('input[name="repair-route"][value="anthropic"]')
  await expect(anthropicRadio).toBeEnabled()
  await anthropicRadio.check()
}

/* ------------------------------------------------------------------ */
/* Fixtures: the fake provider + the extension launched against it      */
/* ------------------------------------------------------------------ */

const test = testBase.extend<{
  fakeAnthropic: FakeAnthropic
  repairExtension: ExtensionSession
}>({
  fakeAnthropic: [
    async ({}, use) => {
      const fake = await startFakeAnthropic()
      await use(fake)
      await fake.close()
    },
    {},
  ],
  repairExtension: [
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

/* ------------------------------------------------------------------ */
/* The scenarios                                                        */
/* ------------------------------------------------------------------ */

test.describe('extension repair (add-repair-flow task 4.2)', () => {
  test.setTimeout(300_000)

  test('renamed class: the repair self-applies (gate passes) and the restarted run succeeds', async ({
    repairExtension: extension,
    portal,
    fakeAnthropic,
  }) => {
    const origin = portalUrl(portal)
    const context = extension.context
    await signInForRunTabs(context, origin)
    const panel = await openSidePanel(context, extension.extensionId)
    await configureAnthropicRoute(panel)

    /* Version 1 is authored against the UNdrifted page and run once: the
     * successful click records the matched role/name (the gate's step-log
     * source). Then the page "changes" — version 2 re-records the SAME flow
     * against the drifted copy, is approved, and the next run fails
     * page-changed at the click. */
    const docOptions = {
      id: 'e2e_repair_class',
      name: 'Monthly statements (class drift)',
      clickLocators: ['css=.search-button'],
    }
    const v1 = statementsWorkflowDoc(origin, { ...docOptions, version: 1, navigatePath: '/statements' })
    await importViaBackground(panel, v1)
    await approveViaBackground(panel, v1.id, v1.version)

    const plainRunId = await runOnDemand(panel, v1.id)
    const plainRun = await waitForRunState(panel, 'the plain-page run succeeding', v1.id, (record) => record.state.status === 'succeeded')
    expect(plainRun.runId).toBe(plainRunId)

    const v2 = statementsWorkflowDoc(origin, { ...docOptions, version: 2, navigatePath: '/statements?drift=class' })
    await importViaBackground(panel, v2)
    await approveViaBackground(panel, v2.id, v2.version)

    const waitRunId = await runOnDemand(panel, v2.id)
    const waiting = await waitForRunState(panel, 'the drifted-page run waiting page-changed', v2.id, waitingPageChanged)
    expect(waiting.runId).toBe(waitRunId)
    expect(waiting.state.waiting?.stepId).toBe('s3')
    expect((waiting.state.failure as PageChangedFailureMirror | undefined)?.pageChanged).toBe('not-found')

    // The automation tab is KEPT on the drifted page — the gate's live page.
    await pollFor<boolean>(
      'the automation tab kept open on the drifted page',
      async () => context.pages().some((page) => page.url().includes('/statements?drift=class')),
      (kept) => kept,
      15_000,
    )

    // The failure-time snapshot and the restart context are stored, and the
    // snapshot carries no raw credential (the sign-in password never left
    // the profile's cookie — masked page text only).
    const snapshots = await pollFor<Record<string, RepairSnapshotMirror>>(
      'the failure-time repair snapshot',
      () => readRepairMap<RepairSnapshotMirror>(panel, 'repairSnapshots'),
      (store) => store[waiting.runId] !== undefined,
    )
    expect(snapshots[waiting.runId]?.stepId).toBe('s3')
    expect(snapshots[waiting.runId]?.kind).toBe('not-found')
    expect(snapshots[waiting.runId]?.snapshot).not.toContain('hunter2')
    const repairRun = (await readRepairMap<RepairRunContextMirror>(panel, 'repairRuns'))[waiting.runId]
    expect(repairRun?.stepId).toBe('s3')
    expect(repairRun?.trigger).toBe('on-demand')

    // The panel's Pending-questions row: the page-changed chip, the
    // classified hint, and the Repair action → the repair view (route B).
    const questionCard = panel.locator('.question-card', { hasText: v2.name })
    await expect(questionCard).toBeVisible({ timeout: 15_000 })
    await expect(questionCard.locator('.chip')).toHaveText('page changed')
    await expect(questionCard).toContainText(NOT_FOUND_HINT)
    await questionCard.getByRole('button', { name: 'Repair' }).click()
    const setupPane = panel.locator('section[aria-label="Repair a broken step"]')
    await expect(setupPane).toBeVisible({ timeout: 20_000 })
    const anthropicRadio = setupPane.locator('input[name="repair-route"][value="anthropic"]')
    await expect(anthropicRadio).toBeEnabled()
    await anthropicRadio.check()

    // The scripted honest fix: role/name first, the recorded class kept as
    // fallback — a FULL version-3 document, only the failed step changed.
    const activeDoc = (await readWorkflowStore(panel))[v2.id]?.versions?.['2']?.doc
    expect(activeDoc, 'the active (drifted) document is stored').toBeDefined()
    fakeAnthropic.setScript([
      repairedAnswer(
        activeDoc as WorkflowDocument,
        's3',
        ['role=button[name="Search"]', 'css=.search-button'],
        "The site renamed the search button's class; target it by button role and visible name instead.",
      ),
    ])

    await setupPane.getByRole('button', { name: 'Start repair' }).click()

    // The proposal pane: the diff against version 2 and Apply repair — the
    // mechanical gate PASSED (the new locator resolves uniquely with the
    // same role and name as the recorded click).
    const proposalPane = panel.locator('section[aria-label="Repair proposal"]')
    await expect(proposalPane).toBeVisible({ timeout: 60_000 })
    await expect(proposalPane.getByText('What changed since the version you approved')).toBeVisible()
    await expect(proposalPane.getByRole('button', { name: 'Apply repair' })).toBeVisible()
    await proposalPane.getByRole('button', { name: 'Apply repair' }).click()

    // Provenance: autoApplied exists ONLY on an actual self-apply. The poll
    // waits for the whole apply write-set (provenance stamp, activation and
    // the change-log entry land in separate storage writes).
    const applied = await pollFor<WorkflowRecordMirror | undefined>(
      'the self-applied version 3 in the workflow store',
      async () => (await readWorkflowStore(panel))[v2.id],
      (record) =>
        record?.versions?.['3']?.provenance?.autoApplied === true &&
        record?.activeVersion === 3 &&
        record?.changeLog.some((entry) => entry.kind === 'repair' && entry.version === 3) === true,
    )
    expect(applied?.versions?.['3']?.provenance).toEqual({ source: 'repair', autoApplied: true })
    expect(applied?.changeLog.some((entry) => entry.kind === 'repair' && entry.version === 3)).toBe(true)

    // Autonomy dropped a level with the repair reason: the ask-human wait
    // already took the ladder to 0 (one rung), and the self-apply logs its
    // own demotion event there.
    await pollFor<AutonomyStoreMirror>(
      'the autonomy store demoted for the self-applied repair',
      async () => (await readStorage<AutonomyStoreMirror>(panel, 'autonomy')) ?? { states: {}, events: {} },
      (store) =>
        store.states[v2.id]?.level === 0 &&
        (store.events[v2.id] ?? []).some((event) => event.reason === 'repair-self-applied'),
    )

    // The device notice names the self-heal.
    await pollFor<DeviceNoticeMirror[]>(
      'the repair-applied device notice',
      async () => readDeviceNotices(panel),
      (notices) => notices.some((notice) => notice.kind === 'repair-applied' && notice.workflowId === v2.id),
    )

    // The occurrence RESTARTED (fresh run id, same on-demand identity) and
    // succeeds against the drifted page — through the repaired locator.
    const restarted = await waitForRunState(
      panel,
      'the restarted run succeeding against the drifted page',
      v2.id,
      (record) => record.state.status === 'succeeded',
      new Set([plainRunId, waiting.runId]),
    )
    expect(restarted.state.log.find((entry) => entry.stepId === 's3')?.locatorMatched).toContain(
      'role=button[name="Search"]',
    )

    // The wait is fully consumed: no waiting run, session complete, the
    // snapshot and the restart context removed with the wait.
    await pollFor<RunHistoryRecord['state'][]>(
      'the waiting run leaving waitingRuns',
      async () => (await readStorage<RunHistoryRecord['state'][]>(panel, STORAGE_KEYS.waitingRuns)) ?? [],
      (runs) => !runs.some((run) => run.runId === waiting.runId),
    )
    const sessions = await readRepairMap<RepairSessionMirror>(panel, 'repairSessions')
    expect(sessions[waiting.runId]?.status).toBe('complete')
    expect((await readRepairMap<RepairSnapshotMirror>(panel, 'repairSnapshots'))[waiting.runId]).toBeUndefined()
    expect((await readRepairMap<RepairRunContextMirror>(panel, 'repairRuns'))[waiting.runId]).toBeUndefined()

    // The wire: exactly one scripted send, no raw credential in it.
    expect(fakeAnthropic.requests, 'one repair send').toHaveLength(1)
    expect(fakeAnthropic.requests[0]?.body).not.toContain('hunter2')
  })

  test('renamed button: the gate refuses the self-apply, the draft is approved and the run restarts', async ({
    repairExtension: extension,
    portal,
    fakeAnthropic,
  }) => {
    const origin = portalUrl(portal)
    const context = extension.context
    await signInForRunTabs(context, origin)
    const panel = await openSidePanel(context, extension.extensionId)
    await configureAnthropicRoute(panel)

    // The same two-version setup, but the drift renames the BUTTON (text and
    // id) — so version 1's recorded locator is the id-based one.
    const docOptions = {
      id: 'e2e_repair_button',
      name: 'Monthly statements (button drift)',
      clickLocators: ['css=#search-button'],
    }
    const v1 = statementsWorkflowDoc(origin, { ...docOptions, version: 1, navigatePath: '/statements' })
    await importViaBackground(panel, v1)
    await approveViaBackground(panel, v1.id, v1.version)

    const plainRunId = await runOnDemand(panel, v1.id)
    const plainRun = await waitForRunState(panel, 'the plain-page run succeeding', v1.id, (record) => record.state.status === 'succeeded')
    expect(plainRun.runId).toBe(plainRunId)

    const v2 = statementsWorkflowDoc(origin, { ...docOptions, version: 2, navigatePath: '/statements?drift=button' })
    await importViaBackground(panel, v2)
    await approveViaBackground(panel, v2.id, v2.version)

    const waitRunId = await runOnDemand(panel, v2.id)
    const waiting = await waitForRunState(panel, 'the drifted-page run waiting page-changed', v2.id, waitingPageChanged)
    expect(waiting.runId).toBe(waitRunId)
    expect(waiting.state.waiting?.stepId).toBe('s3')
    expect((waiting.state.failure as PageChangedFailureMirror | undefined)?.pageChanged).toBe('not-found')

    await openRepairViewViaUi(panel, v2.name)

    // The honest fix: the button is now named "Find" — a proposal the gate
    // must REFUSE (old accessible name "Search" ≠ live name "Find").
    const activeDoc = (await readWorkflowStore(panel))[v2.id]?.versions?.['2']?.doc
    expect(activeDoc, 'the active (drifted) document is stored').toBeDefined()
    fakeAnthropic.setScript([
      repairedAnswer(
        activeDoc as WorkflowDocument,
        's3',
        ['role=button[name="Find"]'],
        'The search button was renamed to "Find"; target it by role and the new name.',
      ),
    ])

    const setupPane = panel.locator('section[aria-label="Repair a broken step"]')
    await setupPane.getByRole('button', { name: 'Start repair' }).click()

    // The proposal pane shows the gate's honest reason and the approval
    // routing — never an Apply button for a refused proposal.
    const proposalPane = panel.locator('section[aria-label="Repair proposal"]')
    await expect(proposalPane).toBeVisible({ timeout: 60_000 })
    await expect(proposalPane.getByText(/does not match the old name/)).toBeVisible()
    await expect(proposalPane.getByRole('button', { name: 'Review and approve' })).toBeVisible()
    await expect(proposalPane.getByRole('button', { name: 'Apply repair' })).toHaveCount(0)
    // The stored session carries the same verdict (plumbing mirror).
    const session = (await readRepairMap<RepairSessionMirror>(panel, 'repairSessions'))[waiting.runId]
    expect(session?.lastProposal?.version).toBe(3)
    expect(session?.lastProposal?.selfApply?.ok).toBe(false)

    // Approve through the REAL approval screen (the proposal pane's
    // hand-off — the version is already stored as a draft).
    await proposalPane.getByRole('button', { name: 'Review and approve' }).click()
    const approvalScreen = panel.locator('section.approval')
    await expect(approvalScreen).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByRole('heading', { name: /Approve .*version 3/ })).toBeVisible()
    await panel.getByRole('button', { name: 'Approve and grant access' }).click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 30_000 })

    // Provenance: an APPROVED repair is `source: 'repair'` with NO stamp.
    const approved = await pollFor<WorkflowRecordMirror | undefined>(
      'the approved repair version 3 in the workflow store',
      async () => (await readWorkflowStore(panel))[v2.id],
      (record) => record?.versions?.['3']?.provenance !== undefined && record?.activeVersion === 3,
    )
    expect(approved?.versions?.['3']?.provenance).toEqual({ source: 'repair' })

    // The accepted repair is the chronic detector's reference…
    await pollFor<RepairFixedMirror | undefined>(
      'the repair-fixed record (version 3)',
      async () => (await readRepairMap<RepairFixedMirror>(panel, 'repairFixed'))[v2.id],
      (fixed) => fixed?.stepId === 's3' && fixed?.version === 3,
    )

    // …and the occurrence restarted and succeeds against the drifted page.
    const restarted = await waitForRunState(
      panel,
      'the restarted run succeeding against the drifted page',
      v2.id,
      (record) => record.state.status === 'succeeded',
      new Set([plainRunId, waiting.runId]),
    )
    expect(restarted.state.log.find((entry) => entry.stepId === 's3')?.locatorMatched).toContain(
      'role=button[name="Find"]',
    )
    await pollFor<RunHistoryRecord['state'][]>(
      'the waiting run leaving waitingRuns',
      async () => (await readStorage<RunHistoryRecord['state'][]>(panel, STORAGE_KEYS.waitingRuns)) ?? [],
      (runs) => !runs.some((run) => run.runId === waiting.runId),
    )

    // The wire: the repair prompt quoted the declared locators and the
    // failure; no raw credential travelled.
    expect(fakeAnthropic.requests, 'one repair send').toHaveLength(1)
    expect(fakeAnthropic.requests[0]?.body).toContain('css=#search-button')
    expect(fakeAnthropic.requests[0]?.body).not.toContain('hunter2')
  })

  test('two failed repairs: the chronic counter pauses the schedule repair-exhausted', async ({
    repairExtension: extension,
    portal,
    fakeAnthropic,
  }) => {
    const origin = portalUrl(portal)
    await signInForRunTabs(extension.context, origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await configureAnthropicRoute(panel)

    // Straight at the drifted page (no undrifted success run is needed —
    // every repair here is refused and approved as a draft). The schedule
    // for the chronic pause to flip is created through the REAL
    // schedule-version click; the document declares no trigger (see the
    // header), so no occurrence alarm is armed and none needs clearing.
    const docOptions = {
      id: 'e2e_repair_chronic',
      name: 'Monthly statements (chronic drift)',
      clickLocators: ['css=.search-button'],
    }
    const v1 = statementsWorkflowDoc(origin, { ...docOptions, version: 1, navigatePath: '/statements?drift=class' })
    await importViaBackground(panel, v1)
    await approveViaBackground(panel, v1.id, v1.version)
    const scheduled = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'schedule-version',
      workflowId: v1.id,
      version: v1.version,
    })
    expect(scheduled.ok, scheduled.error).toBe(true)
    await pollFor<Record<string, ScheduleEntryMirror>>(
      'the schedule entry stored',
      async () => readSchedules(panel),
      (schedules) => schedules[v1.id] !== undefined && schedules[v1.id]?.paused !== true,
    )

    /* Repair cycle 1 — the FULL panel UI loop with a WRONG scripted fix
     * (a guessed class that matches nothing): the gate refuses, the draft
     * is approved, and the restarted run fails page-changed again. */
    const waitRun1 = await runOnDemand(panel, v1.id)
    const waiting1 = await waitForRunState(panel, 'the first page-changed wait', v1.id, waitingPageChanged)
    expect(waiting1.runId).toBe(waitRun1)

    await openRepairViewViaUi(panel, v1.name)

    const activeV1 = (await readWorkflowStore(panel))[v1.id]?.versions?.['1']?.doc
    expect(activeV1, 'the active (drifted) document is stored').toBeDefined()
    fakeAnthropic.setScript([
      repairedAnswer(
        activeV1 as WorkflowDocument,
        's3',
        ['css=.search-primary'],
        "The search button's class changed again; trying the new class name.",
      ),
    ])
    const setupPane = panel.locator('section[aria-label="Repair a broken step"]')
    await setupPane.getByRole('button', { name: 'Start repair' }).click()

    const proposalPane = panel.locator('section[aria-label="Repair proposal"]')
    await expect(proposalPane).toBeVisible({ timeout: 60_000 })
    // The guessed locator matches nothing on the live page — draft only.
    await expect(proposalPane.getByText(/does not match any element on the live page/)).toBeVisible()
    await proposalPane.getByRole('button', { name: 'Review and approve' }).click()
    const approvalScreen = panel.locator('section.approval')
    await expect(approvalScreen).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'Approve and grant access' }).click()
    await expect(approvalScreen).not.toBeVisible({ timeout: 30_000 })

    // The accepted repair is the reference; the restarted run waits at the
    // SAME step again, and the FIRST chronic failure is counted.
    await pollFor<RepairFixedMirror | undefined>(
      'the repair-fixed record (version 2)',
      async () => (await readRepairMap<RepairFixedMirror>(panel, 'repairFixed'))[v1.id],
      (fixed) => fixed?.stepId === 's3' && fixed?.version === 2,
    )
    const waiting2 = await waitForRunState(
      panel,
      'the restarted run waiting page-changed again (at the same step)',
      v1.id,
      waitingPageChanged,
      new Set([waiting1.runId]),
    )
    expect(waiting2.state.waiting?.stepId).toBe('s3')
    await pollFor<WorkflowRecordMirror | undefined>(
      'the first chronic failure counted',
      async () => (await readWorkflowStore(panel))[v1.id],
      (record) => record?.repairFailures === 1,
    )

    /* Repair cycle 2 — the same real flow at message level (the UI loop is
     * pinned above): a second wrong-guess repair (version 3), approved
     * through the real approve-version handler, whose restart fails again. */
    const activeV2 = (await readWorkflowStore(panel))[v1.id]?.versions?.['2']?.doc
    expect(activeV2, 'the approved repair version is stored').toBeDefined()
    fakeAnthropic.setScript([
      repairedAnswer(
        activeV2 as WorkflowDocument,
        's3',
        ['css=.btn-primary'],
        'The class renamed again; trying the next candidate class name.',
      ),
    ])
    const started2 = await panelRequest<{ ok: boolean; outcome?: string; error?: string }>(panel, {
      type: 'repair-start',
      runId: waiting2.runId,
      provider: 'anthropic',
    })
    expect(started2.ok, started2.error).toBe(true)
    expect(started2.outcome).toBe('proposal_stored')
    const session2 = (await readRepairMap<RepairSessionMirror>(panel, 'repairSessions'))[waiting2.runId]
    expect(session2?.lastProposal?.version).toBe(3)
    expect(session2?.lastProposal?.selfApply?.ok).toBe(false)
    const approved3 = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'approve-version',
      workflowId: v1.id,
      version: 3,
    })
    expect(approved3.ok, approved3.error).toBe(true)

    // The SECOND repaired version fails page-changed at the same step: the
    // chronic counter reaches 2 and pauses the schedule repair-exhausted.
    await pollFor<WorkflowRecordMirror | undefined>(
      'the second chronic failure counted',
      async () => (await readWorkflowStore(panel))[v1.id],
      (record) => record?.repairFailures === 2,
      60_000,
    )
    await pollFor<Record<string, ScheduleEntryMirror>>(
      'the schedule paused with pausedReason repair-exhausted',
      async () => readSchedules(panel),
      (schedules) => schedules[v1.id]?.paused === true && schedules[v1.id]?.pausedReason === 'repair-exhausted',
    )
    await pollFor<DeviceNoticeMirror[]>(
      'the repair-exhausted device notice asking to record the job again',
      async () => readDeviceNotices(panel),
      (notices) =>
        notices.some(
          (notice) =>
            notice.kind === 'repair-exhausted' && notice.workflowId === v1.id && notice.text.includes('Record the job again'),
        ),
    )

    // The pause is the workflow's own history: both increments are logged,
    // one of them naming the repair-exhausted pause.
    const record3 = (await readWorkflowStore(panel))[v1.id]
    expect(
      record3?.changeLog.filter((entry) => entry.kind === 'repair' && (entry.detail ?? '').includes('repair-exhausted')).length,
    ).toBeGreaterThan(0)
    // Both repaired versions are approved drafts: `repair` provenance, no stamp.
    expect(record3?.versions?.['2']?.provenance).toEqual({ source: 'repair' })
    expect(record3?.versions?.['3']?.provenance).toEqual({ source: 'repair' })
    // The chronic reference points at the newest accepted repair.
    const fixed = (await readRepairMap<RepairFixedMirror>(panel, 'repairFixed'))[v1.id]
    expect(fixed?.stepId).toBe('s3')
    expect(fixed?.version).toBe(3)

    // The chronic pause clears the occurrence alarm (none was armed without
    // a cron — the honest observable is the absence of one).
    const alarms = await readAlarms(extension.context)
    expect(alarms.some((alarm) => alarm.name === `workflow:${v1.id}`)).toBe(false)
    // A page-changed run of the workflow STILL waits (the newest, from the
    // second restart) — the user must record the job again.
    const stillWaiting = (await readStorage<RunHistoryRecord['state'][]>(panel, STORAGE_KEYS.waitingRuns)) ?? []
    expect(
      stillWaiting.some((run) => run.workflowId === v1.id && run.waiting?.reason === 'page-changed' && run.runId !== waiting2.runId),
    ).toBe(true)
  })
})
