import { randomUUID } from 'node:crypto'
import type { QueryResultRow } from 'pg'

import { expect, test } from '../support/fixtures.js'
import {
  createE2eDatabase,
  isDatabaseReachable,
  spawnBackend,
  type BackendProcess,
  type E2eDatabase,
} from '../support/backend.js'
import { portalUrl, type Portal } from '../support/harness.js'
import {
  E2E_DOMAIN,
  fillPortalSignIn,
  openPanelPage,
  openRecordForm,
  openSidePanel,
  panelRequest,
  pollFor,
  readStorage,
  writeStorage,
} from '../support/runner.js'
import type { BrowserContext, Page } from 'playwright'

/**
 * The HOSTED drafting route FULL STACK (add-hosted-ai-drafting task 4.2):
 * the REAL extension build records on the fixture portal, drafts through
 * the REAL backend relay (`POST /api/v1/drafting/turn`) — the backend
 * process runs with `AI_VENDOR=scripted`, whose answer sequence rides the
 * env (ai/config.ts) — self-tests the draft on the recorded steps, and
 * hands off to the approval screen. A second run drives the SERVER cap
 * mid-session: the relay's `429 ai-cap` surfaces as the plain notice
 * (scope, reset time, the other routes) and the last draft stays kept.
 *
 * Asserted along the way:
 * - the route picker carries the hosted entry ("Included with Solo"), and
 *   the route-A FIRST-USE DISCLOSURE names our server AND the vendor as a
 *   subprocessor BEFORE anything is sent;
 * - the relay conversation carries no raw recorded values (the masked
 *   recording's placeholders travel — asserted on the backend side via the
 *   scripted vendor's captured turns are NOT available cross-process, so
 *   this is asserted through the ledger: exactly the expected rows, no
 *   content columns);
 * - `ai_usage` rows exist per server call with purpose, vendor, tokens and
 *   a settled cost (the SQL assertions read the throwaway database).
 *
 * The database gate (CI has no Postgres) mirrors the attachment spec: the
 * suite skips LOUDLY when the dev server is unreachable.
 */

test.describe('extension drafting (route A, hosted — full stack)', () => {
  test.setTimeout(300_000)

  const PASSWORD = 'correct-horse-battery'

  let db: E2eDatabase | null = null

  test.beforeAll(async () => {
    test.setTimeout(120_000)
    if (!(await isDatabaseReachable())) {
      console.log(
        '\n' +
          '====================================================================\n' +
          '[e2e] SKIPPING extension-hosted-drafting.spec.ts: no Postgres at\n' +
          '[e2e] ' + 'postgres://bwa:bwa@localhost:54321 (override: E2E_DATABASE_URL).\n' +
          '[e2e] The spec needs the REAL backend relay + a throwaway database.\n' +
          '[e2e] Start one: docker compose -f apps/backend/docker-compose.dev.yml up -d postgres\n' +
          '====================================================================',
      )
      test.skip(true, 'Postgres unreachable — the full-stack hosted drafting spec needs a real backend + database')
      return
    }
    db = await createE2eDatabase()
  })

  test.afterAll(async () => {
    await db?.drop()
  })

  /* ---------------------------------------------------------------- */
  /* Mirrors (the drafting spec's storage shapes)                       */
  /* ---------------------------------------------------------------- */

  interface RecordingStepMirror {
    id: string
    type: string
    url?: string
    value?: string
    target?: { locators?: string[] }
    capture: { locators: Array<{ locator: string; matches?: number }>; title?: string | null }
  }
  interface RecordingDocMirror {
    workflowId: string
    name: string
    inputs: Record<string, { type: string }>
    steps: RecordingStepMirror[]
  }
  interface WorkflowStoreMirror {
    [workflowId: string]: {
      origin?: string
      versions?: Record<string, { doc?: { cases?: Record<string, unknown>; steps?: unknown[]; url?: string }; provenance?: { source?: string; route?: string } }>
    }
  }

  /* ---------------------------------------------------------------- */
  /* Shared flow: record → mark v1 → open the drafting screen           */
  /* ---------------------------------------------------------------- */

  async function signInForRunTabs(context: BrowserContext, origin: string): Promise<void> {
    const page = await context.newPage()
    await page.goto(`${origin}/signin`)
    await fillPortalSignIn(page)
    await page.waitForURL('**/statements')
    await page.close()
  }

  /** Records the portal's month-select + search flow and returns { workflowId, recording }. */
  async function recordStatementFlow(
    context: BrowserContext,
    portal: Portal,
    panel: Page,
  ): Promise<{ workflowId: string; recording: RecordingDocMirror; recordedEntryUrl: string }> {
    const origin = portalUrl(portal)
    const MONTH = '2026-03'
    await signInForRunTabs(context, origin)

    const portalPage = await context.newPage()
    await portalPage.goto(origin)
    await expect(portalPage).toHaveURL(/\/statements$/)

    // RECORD (the recorder spec's flow): the active tab is captured.
    await portalPage.bringToFront()
    await openRecordForm(panel)
    await panel.getByLabel('Site to record on').fill('portal.e2e.test')
    await panel.getByLabel('Workflow name').fill('Monthly statement hosted')
    await panel.getByRole('button', { name: 'Record' }).click()
    await expect(panel.locator('.recorder-live')).toBeVisible({ timeout: 20_000 })

    await portalPage.goto(`${origin}/statements`)
    await portalPage.selectOption('#month-filter', MONTH)
    await portalPage.click('#search-button')
    await pollFor(
      'the captured select and click steps',
      async () => (await readStorage<RecorderSessionMirrorLike>(panel, 'recorderSession')) ?? null,
      (session) =>
        session !== null &&
        session.steps.some((step) => step.type === 'select') &&
        session.steps.some((step) => step.type === 'click'),
      30_000,
    )

    await panel.getByRole('button', { name: 'Stop' }).click()
    await expect(panel.getByText('Recording saved.')).toBeVisible({ timeout: 20_000 })
    const recordings = await pollFor<Record<string, RecordingDocMirror>>(
      'the saved recording',
      async () => (await readStorage<Record<string, RecordingDocMirror>>(panel, 'recordings')) ?? {},
      (store) => Object.keys(store).length === 1,
    )
    const [workflowIdKey] = Object.keys(recordings)
    expect(workflowIdKey, 'one recording keyed by its workflow lineage').toBeTruthy()
    const workflowId = workflowIdKey as string

    // MARK the select's masked value as the changing input (the masker's own
    // placeholder name v1) — the draft keeps {{v1}} and declares the input.
    const recording = recordings[workflowId]!
    const selectStep = recording.steps.find((step) => step.type === 'select')
    const marked = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'recorder-update-step',
      workflowId,
      stepId: selectStep?.id,
      update: { markInput: { name: 'v1', type: 'month' } },
    })
    expect(marked?.ok, JSON.stringify(marked)).toBe(true)
    await portalPage.close()

    // REVIEW → "Draft with AI…".
    const recordingRow = panel.locator('.recording-row', { hasText: 'Monthly statement hosted' })
    await expect(recordingRow).toBeVisible({ timeout: 20_000 })
    await recordingRow.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(panel.getByRole('button', { name: 'Draft with AI…' })).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'Draft with AI…' }).click()
    return { workflowId, recording, recordedEntryUrl: recording.steps.find((step) => step.type === 'navigate')?.url ?? '' }
  }

  interface RecorderSessionMirrorLike {
    steps: Array<{ type: string }>
  }

  /**
   * Builds ONE scripted answer (the fenced-JSON format) whose workflow
   * mirrors the recording — the same materials the route-B spec uses.
   * `entryUrl` wrong (the portal root) fails exactly the entry page-check
   * in the self-test; the fixed entry passes.
   */
  function aiDraftAnswer(recording: RecordingDocMirror, version: number, entryUrl: string): string {
    const navigate = recording.steps.find((step) => step.type === 'navigate')
    const select = recording.steps.find((step) => step.type === 'select')
    const click = recording.steps.find((step) => step.type === 'click')
    if (navigate === undefined || select === undefined || click === undefined) {
      throw new Error(`the recording lacks its navigate/select/click steps: ${JSON.stringify(recording.steps.map((step) => step.type))}`)
    }
    const title = navigate.capture?.title ?? 'Statements'
    const locatorList = (step: RecordingStepMirror): string[] =>
      step.target?.locators ?? step.capture.locators.map((candidate) => candidate.locator) ?? []
    const presence =
      click.capture.locators.find((candidate) => candidate.locator.startsWith('css='))?.locator ??
      click.capture.locators.find((candidate) => candidate.matches === 1)?.locator ??
      click.capture.locators[0]?.locator ??
      'css=body'
    const workflow = {
      id: recording.workflowId,
      schema: '1.0',
      version,
      name: recording.name,
      kind: 'fetch',
      permissions: { domains: ['portal.e2e.test'], writes: false },
      inputs: { v1: { type: 'month' } },
      steps: [
        { id: navigate.id, type: 'navigate', url: entryUrl, expect: { textVisible: title } },
        { id: select.id, type: 'select', target: { locators: locatorList(select) }, value: '{{v1}}', effect: 'read', expect: { fieldEquals: '{{v1}}' } },
        { id: click.id, type: 'click', target: { locators: locatorList(click) }, effect: 'read', expect: { elementPresent: presence } },
      ],
      // Deliberately NOT the user's standing answers — the service must
      // overwrite them while keeping `item`.
      cases: { item: click.id, nothingFound: 'stop', several: 'stop' },
    }
    return '```json\n' + JSON.stringify({ workflow, questions: [] }, null, 2) + '\n```'
  }

  /** The AI_* env block for the scripted backend (the answers ride AI_API_KEY as JSON). */
  function scriptedEnv(answers: string[], dailyAttempts: number): Record<string, string> {
    return {
      AI_VENDOR: 'scripted',
      AI_API_KEY: JSON.stringify(answers),
      AI_MODEL: 'scripted-model',
      AI_INPUT_USD_PER_MTOK: '0.5',
      AI_OUTPUT_USD_PER_MTOK: '3',
      AI_MONTHLY_CAP_USD: '5',
      AI_WORKFLOW_DAILY_ATTEMPTS: String(dailyAttempts),
    }
  }

  /** Creates a verified account + pairing code on the spawned backend. */
  async function issuePairingCode(server: BackendProcess): Promise<string> {
    const base = server.baseUrl
    const jsonPost = (path: string, body: unknown, headers: Record<string, string> = {}): RequestInit => ({
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
    const cookieHeaderOf = (response: Response): string =>
      response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(';', 1)[0] ?? '')
        .filter(Boolean)
        .join('; ')
    const email = `hosted-e2e-${randomUUID().slice(0, 8)}@example.com`
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, jsonPost('/api/auth/sign-up/email', { name: 'Hosted E2E', email, password: PASSWORD }))
    expect(signUp.status).toBe(200)
    const verificationToken = await pollFor<string | null>(
      'the email-verification token in the console mailer log',
      async () => server.output().match(/Token: ([A-Za-z0-9_.-]+)/)?.[1] ?? null,
      (token) => token !== null,
      10_000,
    )
    const verify = await fetch(`${base}/api/auth/verify-email?token=${encodeURIComponent(verificationToken!)}&callbackURL=%2Fverified`)
    expect([200, 302]).toContain(verify.status)
    const signIn = await fetch(`${base}/api/auth/sign-in/email`, jsonPost('/api/auth/sign-in/email', { email, password: PASSWORD }))
    expect(signIn.status).toBe(200)
    const issued = await fetch(`${base}/api/v1/devices/pairing-code`, { method: 'POST', headers: { cookie: cookieHeaderOf(signIn) } })
    expect(issued.status).toBe(200)
    const pairing = (await issued.json()) as { code?: string }
    expect(pairing.code, 'pairing-code reply').toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/)
    return pairing.code!
  }

  /** Pairs the extension to the spawned backend through the panel's pair form. */
  async function pairExtension(extension: { context: BrowserContext; extensionId: string }, server: BackendProcess): Promise<Page> {
    const code = await issuePairingCode(server)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    // The backend must be reachable FROM the extension: the e2e build grants
    // *://*.portal.e2e.test/* (any port) and the launch maps the hostname to
    // 127.0.0.1 — the attachments spec's documented seam.
    await writeStorage(panel, 'settings', { backendUrl: `http://${E2E_DOMAIN}:${server.port}` })
    await panel.reload()
    await openPanelPage(panel, 'Account')
    await panel.getByLabel('Pairing code').fill(code)
    await panel.getByRole('button', { name: 'Pair', exact: true }).click()
    await pollFor(
      'the extension storing its device token (a REAL pair)',
      async () => (await readStorage<{ deviceToken?: string; paired?: boolean }>(panel, 'settings')) ?? {},
      (stored) => typeof stored.deviceToken === 'string' && stored.deviceToken !== '' && stored.paired === true,
      20_000,
    )
    return panel
  }

  /** The whole drafting loop runs inside the one awaited drafting-start; re-enter the drafting screen first. */
  async function openDraftingSetup(panel: Page): Promise<void> {
    // The own-AI disclosure gates the FIRST draft on this device.
    await expect(panel.getByText('Before your first draft')).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'I understand — continue' }).click()
    await expect(panel.getByText('Choose how to draft')).toBeVisible({ timeout: 20_000 })
  }

  test('record → hosted disclosure → hosted draft (relay) → self-test → revised draft passes → approval screen; every relay call lands in ai_usage', async ({
    runnerExtension: extension,
    portal,
  }) => {
    test.skip(!db, 'Postgres unreachable — the beforeAll skip note says how to run this spec')
    const database = db as E2eDatabase

    const panel = await openSidePanel(extension.context, extension.extensionId)
    const { workflowId, recording, recordedEntryUrl } = await recordStatementFlow(extension.context, portal, panel)
    await openDraftingSetup(panel)
    expect(recordedEntryUrl, 'the recorded entry navigate carries a url').toBeTruthy()

    /* Pick the HOSTED route: the picker entry is there for every user, and
     /* the route-A first-use disclosure shows BEFORE anything is sent. */
    const hostedRadio = panel.locator('input[name="drafting-route"][value="hosted"]')
    await expect(hostedRadio).toBeEnabled()
    await expect(panel.locator('.drafting-route', { hasText: 'Hosted AI — Included with Solo' })).toBeVisible()
    await hostedRadio.check()
    await expect(panel.getByText('Before your first hosted draft')).toBeVisible({ timeout: 20_000 })
    const disclosure = panel.locator('.drafting-disclosure')
    await expect(disclosure).toContainText('our server')
    await expect(disclosure).toContainText('subprocessor')
    await expect(disclosure).toContainText('OpenRouter')
    await expect(disclosure).toContainText('zero-data-retention')
    // Start stays blocked until the disclosure is accepted — nothing sent.
    await expect(panel.getByRole('button', { name: 'Start drafting' })).toBeDisabled()
    await panel.locator('.drafting-disclosure').getByRole('button', { name: 'I understand — continue' }).click()
    await expect(panel.getByText('Before your first hosted draft')).toHaveCount(0)

    // The standing answers + notes (the service injects the answers into
    // every stored draft; the model's own values are overwritten).
    await panel.locator('input[name="drafting-nothing-found"][value="succeed_empty"]').check()
    await panel.locator('input[name="drafting-several"][value="ask"]').check()
    await panel.getByLabel('Notes for the draft').fill('The statements table is the only table on the page.')

    // Spawn the backend with the SCRIPTED answers (1st: wrong entry — the
    // self-test fails one page check; 2nd: fixed — everything passes).
    const rootUrl = new URL('/', recordedEntryUrl).toString()
    const server = await spawnBackend({
      databaseUrl: database.url,
      extraEnv: scriptedEnv(
        [aiDraftAnswer(recording, 1, rootUrl), aiDraftAnswer(recording, 2, recordedEntryUrl)],
        10,
      ),
    })
    try {
      // Pair AFTER the backend exists (the pairing needs it).
      await pairExtension(extension, server)

      /* START: the whole loop (draft → self-test → feedback → draft →
         self-test PASS) runs inside the one awaited message, through the
         REAL relay. The stored recording still has the raw values; the
         turns the relay saw held only {{v1}} (masked on-device). */
      await panel.getByRole('button', { name: 'Start drafting' }).click()

      const store = await pollFor<WorkflowStoreMirror>(
        'both hosted draft versions in the workflow store (the revised draft stored)',
        async () => (await readStorage<WorkflowStoreMirror>(panel, 'workflows')) ?? {},
        (value) => value[workflowId]?.versions?.['1']?.doc !== undefined && value[workflowId]?.versions?.['2']?.doc !== undefined,
        120_000,
      )
      // Task 3.3: the drafts carry provenance route 'hosted' (v1 fixed the
      // route for the lineage — read-time it rides the stored entry).
      expect(store[workflowId]?.versions?.['1']?.provenance, 'provenance on the stored version').toMatchObject({
        source: 'ai',
        route: 'hosted',
      })
      // The standing answers were injected; the model's own values overwritten.
      expect(store[workflowId]?.versions?.['2']?.doc?.cases).toEqual({
        item: recording.steps.find((step) => step.type === 'click')?.id,
        nothingFound: 'succeed_empty',
        several: 'ask',
      })

      // The approval hand-off (the same screen every draft uses — the
      // route-B drafting spec's assertion: the screen for version 2, built
      // from the document, with the readiness gate showing the replay PASS).
      const approvalScreen = panel.locator('section.approval')
      await expect(approvalScreen).toBeVisible({ timeout: 60_000 })
      await expect(approvalScreen.locator('.approval-title')).toContainText('version 2')
      await expect(approvalScreen.locator('li[data-readiness-id="replay-passed"]', { hasText: 'matched the recording' })).toBeVisible()

      /* THE LEDGER: exactly two relay calls (the revised draft's feedback
         send is the second), both attributed, settled, costed — and NO
         content anywhere (the marker guarantee is pinned in the backend
         unit suite; here we assert the row SHAPES). Scoped to THIS test's
         workflow lineage — the throwaway database is shared across the
         file's tests. */
      const rows = await pollFor<QueryResultRow[]>(
        'the two ai_usage rows (one per relay call)',
        async () =>
          (
            await database.pool.query(
              'select ai_usage.* from ai_usage join workflows w on w.id = ai_usage.workflow_id where w.client_id = $1 order by ai_usage.created_at',
              [workflowId],
            )
          ).rows as QueryResultRow[],
        (value) => value.length === 2,
        20_000,
      )
      for (const row of rows) {
        expect(row.purpose).toBe('draft')
        expect(row.vendor).toBe('scripted')
        expect(row.model).toBe('scripted-model')
        expect(Number(row.input_tokens)).toBeGreaterThan(0)
        expect(Number(row.cost_micro_usd)).toBeGreaterThan(0)
        expect(row.settled_at).not.toBeNull()
        expect(row.session_id, 'the session uuid the device minted').toBeTruthy()
        expect(JSON.stringify(row)).not.toContain('2026-03') // the raw month value never landed
      }
      // The workflow row was resolved (resolve-or-create) and named by the
      // later backup push (or still the client id placeholder).
      const workflowRows = (await database.pool.query('select client_id from workflows')).rows as Array<{ client_id: string }>
      expect(workflowRows.map((row) => row.client_id)).toContain(workflowId)
    } finally {
      await server.stop()
    }
  })

  test('the server cap reached mid-session shows the plain message and keeps the last draft', async ({
    runnerExtension: extension,
    portal,
  }) => {
    test.skip(!db, 'Postgres unreachable — the beforeAll skip note says how to run this spec')
    const database = db as E2eDatabase

    const panel = await openSidePanel(extension.context, extension.extensionId)
    const { workflowId, recording, recordedEntryUrl } = await recordStatementFlow(extension.context, portal, panel)
    await openDraftingSetup(panel)

    const hostedRadio = panel.locator('input[name="drafting-route"][value="hosted"]')
    await hostedRadio.check()
    // The disclosure is once per DEVICE — this is a fresh extension profile,
    // so it shows again here.
    await expect(panel.getByText('Before your first hosted draft')).toBeVisible({ timeout: 20_000 })
    await panel.locator('.drafting-disclosure').getByRole('button', { name: 'I understand — continue' }).click()
    await panel.locator('input[name="drafting-nothing-found"][value="succeed_empty"]').check()
    await panel.locator('input[name="drafting-several"][value="ask"]').check()

    // The server cap: ONE hosted attempt per workflow per day. The first
    // relay call succeeds (the draft fails its self-test — wrong entry —),
    // and the feedback auto-send is REFUSED by the cap: the mid-session
    // answer the task describes.
    const rootUrl = new URL('/', recordedEntryUrl).toString()
    const server = await spawnBackend({
      databaseUrl: database.url,
      extraEnv: scriptedEnv([aiDraftAnswer(recording, 1, rootUrl)], 1),
    })
    try {
      await pairExtension(extension, server)

      await panel.getByRole('button', { name: 'Start drafting' }).click()

      /* The plain cap message: which cap, when it resets, the other routes.
         The reply carries it to the starting panel (the loop ran inside the
         one awaited message). */
      await expect(panel.getByText('daily hosted AI limit for this workflow', { exact: false })).toBeVisible({
        timeout: 120_000,
      })
      await expect(panel.getByText(/resets/i)).toBeVisible()
      await expect(panel.getByText('own API key', { exact: false })).toBeVisible()

      /* The last draft is KEPT: version 1 stored as an unapproved draft —
         reviewable, never discarded. */
      const store = await pollFor<WorkflowStoreMirror>(
        'the kept draft version in the workflow store',
        async () => (await readStorage<WorkflowStoreMirror>(panel, 'workflows')) ?? {},
        (value) => value[workflowId]?.versions?.['1']?.doc !== undefined,
        30_000,
      )
      expect(store[workflowId]?.versions?.['1']?.doc?.cases).toBeDefined()

      /* The ledger: exactly ONE relay call happened for THIS workflow (the
         second was refused BEFORE any vendor call and reserves no row).
         Scoped to the lineage — the throwaway database is shared. */
      const rows = await pollFor<QueryResultRow[]>(
        'the single ai_usage row',
        async () =>
          (
            await database.pool.query(
              'select ai_usage.* from ai_usage join workflows w on w.id = ai_usage.workflow_id where w.client_id = $1',
              [workflowId],
            )
          ).rows as QueryResultRow[],
        (value) => value.length === 1,
        20_000,
      )
      expect(rows[0]?.purpose).toBe('draft')
      expect(rows[0]?.settled_at).not.toBeNull()
    } finally {
      await server.stop()
    }
  })
})
