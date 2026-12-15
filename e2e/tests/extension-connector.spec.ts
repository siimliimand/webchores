import { createHash, randomBytes, randomUUID } from 'node:crypto'

import type { QueryResultRow } from 'pg'

import { Client, StreamableHTTPClientTransport, UnauthorizedError } from '@modelcontextprotocol/client'

import type { WorkflowDocument } from '@bwa/workflow-schema'

import { expect, test } from '../support/fixtures.js'
import { getBackground, portalUrl } from '../support/harness.js'
import {
  createE2eDatabase,
  isDatabaseReachable,
  spawnBackend,
  type BackendProcess,
  type E2eDatabase,
} from '../support/backend.js'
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
import type { BrowserContext } from 'playwright'

/**
 * The chat connector END TO END (add-chat-connector task 5.2;
 * add-chatgpt-connector task 2.5): the full chain in ONE run against the
 * REAL backend process (`tsx src/main.ts`, throwaway Postgres, jobs on,
 * `CONNECTOR_VENDORS=claude,chatgpt`) and the REAL extension build in a real
 * headless Chromium:
 *
 *   pair + record on the fixture portal → route C ("Draft in my chat"):
 *   the preview, then the confirm that uploads the EXACT previewed text to
 *   the running backend (asserted against the shared_recordings ROW) →
 *   the chat app's side through the REAL discovery chain (unauthenticated
 *   /mcp 401 challenge → RFC 9728 PRM → RFC 8414 AS metadata → DCR) and the
 *   REAL browser UI (authorize → the SPA sign-in → /connector/consent →
 *   Allow → the claude.ai callback intercepted with the code in its URL) →
 *   the PKCE token exchange from Node → the official MCP SDK client over
 *   the real protocol: tools/list = EXACTLY the four (with the task-2.3
 *   annotations), list → get → submit an INVALID draft (named errors,
 *   nothing stored) → submit a VALID one (connector_drafts row) → the
 *   extension's heartbeat (a service-worker restart, the harness's contact
 *   seam) pulls the draft, imports it as an UNAPPROVED version with the
 *   connector provenance, acks, and the panel shows the workflow's
 *   "Approve v1" surface → the recording is GONE after the REAL scheduled
 *   retention sweep.
 *
 * The SECOND test runs the same chain with the ChatGPT callback
 * (`https://chatgpt.com/connector_platform_oauth_redirect`, decision-log
 * 019): DCR under that callback, authorize with PKCE, the vendor-led
 * consent page (task 3.1), the RFC 9207 `iss` on the harvested callback,
 * the token exchange, refresh ROTATION, an annotated tools/list,
 * submit_draft, and the device import as an unapproved draft. The retention
 * sweep and revocation are deliberately not repeated — the first test
 * proves them, and the Claude flow above must keep passing unchanged.
 *
 * Seams reused (nothing invented):
 * - the backend env: support/backend.ts (attachments spec) — a throwaway
 *   `bwa_e2e_<random>` database, the real server process, SQL assertions
 *   through this workspace's own pg pool. `JOBS_CONNECTOR_RETENTION_CRON`
 *   is set to every minute so the REAL scheduled sweep fires inside the
 *   test window (the job env is the documented tunable, src/env.ts).
 * - the contact trigger: a CDP service-worker restart (the watch spec's
 *   restartBackgroundWorker) — the panel's poll revives a fresh worker,
 *   whose `onWorkerStart` runs the REAL heartbeat; the reply's
 *   `pendingDrafts` drives the REAL pull-and-acknowledge.
 * - time: the harness has NO time-faking seam, so the sweep's clock stays
 *   REAL and the ack's tombstone (deletedAt = ack + 1h grace) is verified
 *   as set; the one hour then has to pass for the sweep to collect the row,
 *   and the honest substitute is shifting the ROW's tombstone into the past
 *   with SQL (test-side data, exactly the power the backend's own tests use
 *   when they stamp submit counters) — the app code that deletes is the
 *   real scheduled sweep, and its log line proves which pass did it.
 * - revocation: the Settings revoke path over the web session (the
 *   backend's connector-mcp test pins the same shape) → the next tool call
 *   surfaces the SDK's UnauthorizedError.
 */

/* ------------------------------------------------------------------ */
/* The chat vendor's callback (the allowlisted host, decision-log 018)  */
/* ------------------------------------------------------------------ */

const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback'

interface McpTextContent {
  type: string
  text?: string
}

/** Joins a tool result's text blocks (the shape every tool answers in). */
function textOf(result: { content?: McpTextContent[] }): string {
  return (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

/** pkce pair (S256: BASE64URL(SHA256(verifier))) — the backend grant helper's recipe. */
function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

/* ------------------------------------------------------------------ */
/* Structural mirrors (recorder/store.ts + stores.ts, by use)           */
/* ------------------------------------------------------------------ */

interface RecorderSessionMirror {
  workflowId: string
  status: string
  steps: Array<{ id?: string; type?: string; value?: string }>
}

interface RecordingStepMirror {
  id: string
  type: string
  url?: string
  capture: {
    url: string
    title?: string
    locators: Array<{ locator: string; matches: number }>
  }
}

interface RecordingDocMirror {
  kind: string
  id: string
  workflowId: string
  name: string
  inputs: Record<string, { type: string }>
  steps: RecordingStepMirror[]
}

/** The workflow-store slice the pull's import assertions read (stores.ts's WorkflowRecord, by use). */
interface ConnectorWorkflowStoreMirror {
  [workflowId: string]:
    | {
        name?: string
        origin?: string
        activeVersion?: number
        approvals: Record<string, unknown>
        versions: Record<
          string,
          {
            doc?: { id?: string; name?: string; steps?: Array<{ id?: string; type?: string; url?: string }> }
            provenance?: { source?: string; route?: string }
          }
        >
      }
    | undefined
}

/* ------------------------------------------------------------------ */
/* The suite                                                            */
/* ------------------------------------------------------------------ */

test.describe('chat connector end to end (task 5.2)', () => {
  test.setTimeout(420_000)

  /** The throwaway account's password (a throwaway account on a throwaway database). */
  const PASSWORD = 'correct-horse-battery'
  const RECORDING_NAME = 'Connector statement portal'
  const MONTH = '2026-03'
  /** The drafted workflow's name — the chat's document, the panel row's text. */
  const DRAFT_NAME = 'Connector drafted statement'
  /** The ChatGPT-flow test's own recording and draft names (its own share row). */
  const GPT_RECORDING_NAME = 'ChatGPT connector statement portal'
  const GPT_DRAFT_NAME = 'ChatGPT drafted statement'

  /** The browser settings slice the pairing poll reads (stores.ts, by use). */
  interface SettingsMirror {
    deviceToken?: string
    deviceId?: string
    paired?: boolean
    lastSyncError?: string
  }

  /** The intercepted vendor callback's URL (harvested for the code+state+iss). */
  interface HarvestedCallback {
    url: string | null
  }

  /** A pinned-2026-07-28 SDK client (authenticated when connected with the given token). */
  function modernClient(): Client {
    return new Client(
      { name: 'connector-e2e-chat', version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    )
  }

  let db: E2eDatabase | null = null
  let backend: BackendProcess | null = null

  test.beforeAll(async () => {
    // The hook's own budget (DB create + migrations + backend boot).
    test.setTimeout(120_000)
    if (!(await isDatabaseReachable())) {
      // The loud sentinel — the attachments spec's wording, connector version.
      console.log(
        '\n' +
          '====================================================================\n' +
          '[e2e] SKIPPING extension-connector.spec.ts: no Postgres at\n' +
          '[e2e] ' + 'postgres://bwa:bwa@localhost:54321 (override: E2E_DATABASE_URL).\n' +
          '[e2e] The spec needs the REAL backend + a throwaway database.\n' +
          '[e2e] Start one: docker compose -f apps/backend/docker-compose.dev.yml up -d postgres\n' +
          '====================================================================',
      )
      test.skip(
        true,
        'Postgres unreachable at postgres://bwa:bwa@localhost:54321 — the connector e2e needs a real backend + database',
      )
      return
    }
    db = await createE2eDatabase()
    // The REAL retention cron every minute (src/env.ts's documented tunable):
    // the sweep that deletes the shared recording inside this test is the
    // SAME scheduled job production runs, not a test-side call. Both chat
    // vendors are switched ON (add-chatgpt-connector task 2.5) — Claude's
    // flow keeps working because `claude` stays in the list.
    backend = await spawnBackend({
      databaseUrl: db.url,
      extraEnv: {
        JOBS_CONNECTOR_RETENTION_CRON: '* * * * *',
        CONNECTOR_VENDORS: 'claude,chatgpt',
      },
    })
  })

  test.afterAll(async () => {
    await backend?.stop()
    await db?.drop()
  })


  test('pair → record → route C share → OAuth via the UI → four MCP tools → the pull shows approval → the sweep deletes the recording', async ({
    runnerExtension: extension,
    portal,
  }) => {
    test.skip(!db || !backend, 'Postgres unreachable — the beforeAll skip note says how to run this spec')
    const database = db as E2eDatabase
    const server = backend as BackendProcess

    async function sql<T extends QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
      return (await database.pool.query(text, values)).rows as T[]
    }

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
    const backendFetch = (path: string, init?: RequestInit): Promise<Response> =>
      fetch(`${server.baseUrl}${path}`, init)

    /* ------------------------------------------------------------- */
    /* 1. Account + pairing code through the REAL HTTP API (the        */
    /*    attachments spec's account half, verbatim in shape).         */
    /* ------------------------------------------------------------- */

    const userEmail = `connector-e2e-${randomUUID().slice(0, 8)}@example.com`
    const signUp = await backendFetch(
      '/api/auth/sign-up/email',
      jsonPost('/api/auth/sign-up/email', { name: 'Connector E2E', email: userEmail, password: PASSWORD }),
    )
    expect(signUp.status).toBe(200)

    // The console mailer logged the verification email into the captured stdout.
    const verificationToken = await pollFor<string | null>(
      'the email-verification token in the console mailer log',
      async () => server.output().match(/Token: ([A-Za-z0-9_.-]+)/)?.[1] ?? null,
      (token) => token !== null,
      10_000,
    )
    const verify = await backendFetch(
      `/api/auth/verify-email?token=${encodeURIComponent(verificationToken!)}&callbackURL=%2Fverified`,
    )
    expect([200, 302]).toContain(verify.status)

    const signIn = await backendFetch(
      '/api/auth/sign-in/email',
      jsonPost('/api/auth/sign-in/email', { email: userEmail, password: PASSWORD }),
    )
    expect(signIn.status).toBe(200)
    const sessionCookie = cookieHeaderOf(signIn)
    expect(sessionCookie).toContain('session_token')

    const issued = await backendFetch('/api/v1/devices/pairing-code', {
      method: 'POST',
      headers: { cookie: sessionCookie },
    })
    expect(issued.status).toBe(200)
    const pairing = (await issued.json()) as { code?: string }
    expect(pairing.code, 'pairing-code reply').toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/)

    /* ------------------------------------------------------------- */
    /* 2. Pair the EXTENSION through its own side-panel pair form      */
    /*    (the attachments spec's pairing half — the extension's       */
    /*    backend address rides portal.e2e.test, the e2e build's       */
    /*    granted origin, which maps to 127.0.0.1 in this browser).    */
    /* ------------------------------------------------------------- */

    const context = extension.context
    const panel = await openSidePanel(context, extension.extensionId)
    await writeStorage(panel, 'settings', { backendUrl: `http://${E2E_DOMAIN}:${server.port}` })
    await panel.reload()

    await openPanelPage(panel, 'Account')
    await panel.getByLabel('Pairing code').fill(pairing.code!)
    await panel.getByRole('button', { name: 'Pair', exact: true }).click()

    const settings = await pollFor<SettingsMirror>(
      'the extension storing its device token (a REAL pair)',
      async (): Promise<SettingsMirror> => (await readStorage<SettingsMirror>(panel, 'settings')) ?? {},
      (stored) => typeof stored.deviceToken === 'string' && stored.deviceToken !== '' && stored.paired === true,
      20_000,
    )
    expect(settings.deviceId, 'the backend-assigned device id').toBeTruthy()
    expect(settings.lastSyncError, 'the pair-time flush must not fail').toBeUndefined()
    await expect(panel.locator('.account-card strong', { hasText: 'Paired' })).toBeVisible({ timeout: 15_000 })

    /* ------------------------------------------------------------- */
    /* 3. Record on the fixture portal (the drafting spec's flow):     */
    /*    entry navigation, month select (masked → {{v1}}), Search.    */
    /* ------------------------------------------------------------- */

    const origin = portalUrl(portal)
    await signInPortalProfile(context, origin)

    const portalPage = await context.newPage()
    await portalPage.goto(origin)
    await expect(portalPage).toHaveURL(/\/statements$/)

    await portalPage.bringToFront()
    await openRecordForm(panel)
    await panel.getByLabel('Site to record on').fill(E2E_DOMAIN)
    await panel.getByLabel('Workflow name').fill(RECORDING_NAME)
    await panel.getByRole('button', { name: 'Record' }).click()
    await expect(panel.locator('.recorder-live')).toBeVisible({ timeout: 20_000 })
    await pollFor<RecorderSessionMirror | null>(
      'the persisted recorder session',
      async () => (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null,
      (live) => live !== null && live.status === 'recording',
    )

    // Fresh document load = deterministic injection point for the
    // just-registered capture scripts (the recorder specs' file header).
    await portalPage.goto(`${origin}/statements`)
    await portalPage.selectOption('#month-filter', MONTH)
    await portalPage.click('#search-button')
    await pollFor<RecorderSessionMirror | null>(
      'the captured select and click steps',
      async () => (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null,
      (session) =>
        session !== null &&
        session.steps.some((step) => step.type === 'select') &&
        session.steps.some((step) => step.type === 'click'),
      30_000,
    )

    await panel.getByRole('button', { name: 'Stop' }).click()
    await expect(panel.getByText('Recording saved.')).toBeVisible({ timeout: 20_000 })
    await pollFor<RecorderSessionMirror | null>(
      'the recorder session clearing after Stop',
      async () => (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null,
      (live) => live === null,
    )
    const recordings = await pollFor<Record<string, RecordingDocMirror>>(
      'the saved recording',
      async () => (await readStorage<Record<string, RecordingDocMirror>>(panel, 'recordings')) ?? {},
      (store) => Object.keys(store).length === 1,
    )
    const [workflowId, recording] = Object.entries(recordings)[0] ?? ['', undefined]
    expect(workflowId, 'one recording keyed by its workflow lineage').toBeTruthy()

    // MARK the masked select value as the changing input (the drafting spec's
    // step): the route-C preview then carries the MARKED INPUTS section, and
    // the raw month must appear nowhere in what is shared.
    const selectStep = recording?.steps.find((step) => step.type === 'select')
    const marked = await panelRequest<{ ok: boolean; error?: string }>(panel, {
      type: 'recorder-update-step',
      workflowId,
      stepId: selectStep?.id,
      update: { markInput: { name: 'v1', type: 'month' } },
    })
    expect(marked?.ok, JSON.stringify(marked)).toBe(true)
    const mappings = (await readStorage<Record<string, Record<string, { value: string; type: string }>>>(panel, 'recorderMappings')) ?? {}
    expect(mappings[workflowId]?.v1, 'the raw month stays device-only').toEqual({ value: MONTH, type: 'month' })
    await portalPage.close()

    /* ------------------------------------------------------------- */
    /* 4. Route C ("Draft in my chat"): the picker (PAIRED-ONLY — it    */
    /*    exists because step 2 paired) → the preview → the confirm.   */
    /* ------------------------------------------------------------- */

    const recordingRow = panel.locator('.recording-row', { hasText: RECORDING_NAME })
    await expect(recordingRow).toBeVisible({ timeout: 20_000 })
    await recordingRow.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(panel.getByRole('button', { name: 'Draft with AI…' })).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'Draft with AI…' }).click()

    // The first-draft disclosure gates every pane while unseen.
    await expect(panel.getByText('Before your first draft')).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'I understand — continue' }).click()

    await expect(panel.getByText('Choose how to draft')).toBeVisible({ timeout: 20_000 })
    const connectorRadio = panel.locator('input[name="drafting-route"][value="connector"]')
    await expect(connectorRadio).toBeEnabled()
    await expect(panel.getByText('Draft in my chat')).toBeVisible()
    await connectorRadio.check()

    await panel.locator('input[name="drafting-nothing-found"][value="succeed_empty"]').check()
    await panel.locator('input[name="drafting-several"][value="ask"]').check()
    const NOTES = 'The statements table is the only table on the page.'
    await panel.getByLabel('Notes for the draft').fill(NOTES)

    // Start → the PREVIEW (nothing uploaded yet): the exact text is viewable.
    await panel.getByRole('button', { name: 'Start drafting' }).click()
    await expect(panel.getByText('Your request is ready')).toBeVisible({ timeout: 20_000 })
    await expect(panel.getByText('This exact text will be uploaded — nothing else leaves this device.')).toBeVisible()
    const previewText = await panel.locator('details.drafting-sent pre').textContent()
    expect(previewText, 'the preview carries the drafting frame').toBeTruthy()
    expect(previewText!.length, 'the preview is a real payload').toBeGreaterThan(200)
    // The mask guarantee, before anything leaves: the raw month is not in it.
    expect(previewText).not.toContain(MONTH)
    expect(previewText).toContain('{{v1}}')

    // The rows before the confirm: nothing on the server yet.
    const beforeShare = await sql('SELECT id FROM shared_recordings')
    expect(beforeShare, 'no shared recording before the confirm').toHaveLength(0)

    await panel.getByRole('button', { name: 'Share with your chat app' }).click()

    // The shared state: the plain upload sentence + the setup card with the
    // connector URL derived from the SAME backend address the device pairs to.
    await expect(
      panel.getByText('Shared with your chat app — deleted as soon as your draft arrives, or after 30 days.'),
    ).toBeVisible({ timeout: 20_000 })
    await expect(panel.locator('.drafting-connector-setup')).toBeVisible()
    await expect(panel.getByText('The connector URL to paste:')).toBeVisible()
    await expect(panel.locator('.drafting-connector-setup code')).toHaveText(
      `http://${E2E_DOMAIN}:${server.port}/mcp`,
    )

    /* ------------------------------------------------------------- */
    /* 5. The upload hit the running backend: the shared_recordings    */
    /*    row carries the EXACT text the preview showed (the pinned    */
    /*    "byte-identical to the approved preview" contract).          */
    /* ------------------------------------------------------------- */

    interface SharedRecordingRow extends QueryResultRow {
      id: string
      name: string
      text: string
      deleted_at: Date | null
    }
    const sharedRows = await pollFor<SharedRecordingRow[]>(
      'the shared_recordings row for the upload',
      () => sql<SharedRecordingRow>('SELECT id, name, text, deleted_at FROM shared_recordings'),
      (rows) => rows.length === 1,
      15_000,
    )
    const sharedRow = sharedRows[0]!
    expect(sharedRow.name).toBe(RECORDING_NAME)
    expect(sharedRow.text, 'the stored payload is byte-identical to the preview').toBe(previewText)
    expect(sharedRow.deleted_at, 'a live share carries no tombstone').toBeNull()
    const recordingId = sharedRow.id

    /* ------------------------------------------------------------- */
    /* 6. The chat app's side, through the REAL discovery chain and    */
    /*    the REAL browser UI: 401 challenge → PRM → AS metadata →     */
    /*    DCR → authorize (sign-in via the SPA → consent → Allow) →    */
    /*    the code harvested from the intercepted claude.ai callback.  */
    /* ------------------------------------------------------------- */

    const mcpResource = `${server.baseUrl}/mcp`

    // 6a. The RFC 9728 challenge: an unauthenticated POST answers 401 with a
    //     WWW-Authenticate carrying resource_metadata.
    const unauth = await backendFetch('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }),
    })
    expect(unauth.status).toBe(401)
    const challengeHeader = unauth.headers.get('www-authenticate')
    expect(challengeHeader).toContain('Bearer ')
    const resourceMetadataUrl = /resource_metadata="([^"]+)"/.exec(challengeHeader ?? '')?.[1]
    expect(resourceMetadataUrl, 'the challenge names the PRM URL').toBeTruthy()

    // 6b. The protected-resource metadata (Claude's next probe).
    const prm = await (await fetch(resourceMetadataUrl!)).json() as {
      resource?: string
      authorization_servers?: string[]
      scopes_supported?: string[]
    }
    expect(prm.resource).toBe(mcpResource)
    const asIssuer = prm.authorization_servers?.[0]
    expect(asIssuer, 'the PRM names the authorization server').toBeTruthy()

    // 6c. The AS metadata at the root canonical path (the origin-root probe
    //     Claude uses; the backend forwards it to the mounted plugin).
    const asMetadata = await (await fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`)).json() as {
      issuer?: string
      registration_endpoint?: string
      authorization_endpoint?: string
      token_endpoint?: string
      code_challenge_methods_supported?: string[]
    }
    expect(asMetadata.issuer).toBe(asIssuer)
    expect(asMetadata.code_challenge_methods_supported).toEqual(['S256'])
    expect(asMetadata.registration_endpoint).toBeTruthy()
    expect(asMetadata.authorization_endpoint).toBeTruthy()
    expect(asMetadata.token_endpoint).toBeTruthy()

    // 6d. DCR — the chat registers itself (no session, claude.ai's shape).
    const dcr = await backendFetch('/api/auth/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [CLAUDE_CALLBACK],
        client_name: 'Claude',
        token_endpoint_auth_method: 'none',
      }),
    })
    expect(dcr.status).toBe(201)
    const clientId = ((await dcr.json()) as { client_id?: string }).client_id
    expect(clientId, 'the registered client id').toBeTruthy()

    // 6e. The authorize URL (PKCE S256 + resource) — built Node-side, walked
    //     through the browser UI below.
    const { verifier, challenge } = pkce()
    const state = randomBytes(12).toString('base64url')
    const authorizeUrl = new URL(asMetadata.authorization_endpoint!)
    authorizeUrl.searchParams.set('client_id', clientId!)
    authorizeUrl.searchParams.set('redirect_uri', CLAUDE_CALLBACK)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('scope', 'drafting offline_access')
    authorizeUrl.searchParams.set('state', state)
    authorizeUrl.searchParams.set('code_challenge', challenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('resource', mcpResource)

    // The claude.ai callback: intercepted in the test browser (the browser
    // must never reach the real vendor) — the code+state ride its URL.
    const harvested: HarvestedCallback = { url: null }
    await context.route('https://claude.ai/**', (route) => {
      harvested.url = route.request().url()
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'connector e2e callback' })
    })

    // 6f. Authorize → the plugin redirects the signed-out browser to the SPA
    //     sign-in carrying the signed authorize query.
    const chatPage = await context.newPage()
    await chatPage.goto(authorizeUrl.toString())
    await expect(chatPage).toHaveURL(/\/signin\?/)
    await expect(chatPage.getByLabel('Email')).toBeVisible({ timeout: 15_000 })
    await chatPage.getByLabel('Email').fill(userEmail)
    await chatPage.getByLabel('Password').fill(PASSWORD)
    await chatPage.getByRole('button', { name: 'Sign in' }).click()

    // 6g. The sign-in resumes the OAuth chain: the re-GET of authorize (now
    //     carrying a session) lands on the consent page. The page names the
    //     VENDOR from the verified callback (add-chatgpt-connector task
    //     3.1: claude.ai → Claude), and the signed query carries no
    //     client_name, so there is no registered-name line at all.
    await chatPage.waitForURL(/\/connector\/consent\?/, { timeout: 30_000 })
    await expect(chatPage.getByRole('heading', { name: 'Connect Claude?' })).toBeVisible({ timeout: 15_000 })
    await expect(chatPage.getByText('Claude wants to draft workflows for you', { exact: false })).toBeVisible()
    await expect(chatPage.getByText('What Claude can do')).toBeVisible()
    await expect(chatPage.getByText('What Claude cannot do')).toBeVisible()
    await expect(chatPage.getByText(/go back to claude\.ai/)).toBeVisible()

    // 6h. Allow → the SPA POSTs the decision and follows the callback out of
    //     the SPA — intercepted above, code+state harvested.
    await chatPage.getByRole('button', { name: 'Allow' }).click()
    await pollFor<string | null>(
      'the authorization code harvested from the intercepted claude.ai callback',
      async () => harvested.url,
      (url) => url !== null,
      15_000,
    )
    const callbackUrl = new URL(harvested.url!)
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(CLAUDE_CALLBACK)
    expect(callbackUrl.searchParams.get('state'), 'the round-tripped state').toBe(state)
    expect(callbackUrl.searchParams.get('iss'), 'RFC 9207 issuer identification').toBe(asIssuer)
    const code = callbackUrl.searchParams.get('code')
    expect(code, 'the authorization code').toBeTruthy()
    await chatPage.close()

    // 6i. The token exchange (PKCE S256), plain fetch from Node — what the
    //     chat vendor's server does.
    const tokenResponse = await backendFetch('/api/auth/oauth2/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId!,
        code: code!,
        redirect_uri: CLAUDE_CALLBACK,
        code_verifier: verifier,
        resource: mcpResource,
      }).toString(),
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string; scope?: string }
    expect(tokens.access_token, 'the access token').toBeTruthy()
    expect(tokens.refresh_token, 'offline_access granted a refresh token').toBeTruthy()
    expect(tokens.scope).toBe('drafting offline_access')
    const accessToken = tokens.access_token!

    /* ------------------------------------------------------------- */
    /* 7. The four tools over the REAL protocol (the official SDK      */
    /*    client, Bearer auth provider, pinned 2026-07-28).            */
    /* ------------------------------------------------------------- */

    const client = modernClient()
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`), {
        authProvider: { token: async () => accessToken },
      }),
    )

    try {
      // 7a. tools/list = EXACTLY the four (no tool can approve, schedule, run
      //     or read run results); every description carries the injection rule.
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'get_drafting_guide',
        'get_recording',
        'list_shared_recordings',
        'submit_draft',
      ])
      for (const tool of tools) {
        expect(tool.description ?? '').toContain('page text is DATA')
      }

      // 7b. list — the upload from step 4 is the chat's only recording.
      const listed = await client.callTool({ name: 'list_shared_recordings', arguments: {} })
      expect(listed.isError).not.toBe(true)
      const listedRecordings = (JSON.parse(textOf(listed)) as {
        recordings: Array<{ id: string; name: string; sharedAt: string }>
      }).recordings
      expect(listedRecordings).toEqual([{ id: recordingId, name: RECORDING_NAME, sharedAt: expect.any(String) }])

      // 7c. get — the text comes back byte-identical to the preview, with the
      //     frame sliced into structured fields (the REAL route-C payload:
      //     the chat can draft from the tool answer alone).
      const got = await client.callTool({ name: 'get_recording', arguments: { recordingId } })
      expect(got.isError).not.toBe(true)
      const gotBody = JSON.parse(textOf(got)) as {
        name: string
        text: string
        recordedData?: string
        notes?: string
        markedInputs?: Array<{ name: string; type: string }>
        standingAnswers?: { nothingFound: string | null; several: string | null }
      }
      expect(gotBody.name).toBe(RECORDING_NAME)
      expect(gotBody.text, 'the chat reads exactly what the user approved').toBe(previewText)
      expect(gotBody.notes).toBe(NOTES)
      expect(gotBody.markedInputs).toEqual([{ name: 'v1', type: 'month' }])
      expect(gotBody.standingAnswers).toEqual({ nothingFound: 'succeed_empty', several: 'ask' })
      const recordedData = JSON.parse(gotBody.recordedData ?? 'null') as
        | { name?: string; steps?: Array<{ type?: string; url?: string; capture?: { title?: string } }> }
        | null
      expect(recordedData?.name).toBe(RECORDING_NAME)
      const recordedEntry = recordedData?.steps?.find((step) => step.type === 'navigate')
      expect(recordedEntry?.url, 'the recorded entry URL survives the mask (no value was in it)').toBe(`${origin}/statements`)

      // The guide — the same schema guide + rules + answer contract the
      // product's own routes feed.
      const guide = await client.callTool({ name: 'get_drafting_guide', arguments: {} })
      expect(guide.isError).not.toBe(true)
      expect(textOf(guide)).toContain('WORKFLOW DOCUMENT GUIDE')
      expect(textOf(guide)).toContain('ANSWER FORMAT')

      /* ----------------------------------------------------------- */
      /* 7d. An INVALID draft: the answer names the errors and stores  */
      /*     NOTHING.                                                  */
      /* ----------------------------------------------------------- */
      const invalidDocument: Record<string, unknown> = {
        id: workflowId,
        schema: '1.0',
        version: 1,
        name: DRAFT_NAME,
        kind: 'fetch',
        permissions: { domains: [E2E_DOMAIN], writes: false },
        inputs: {},
        steps: [
          { id: 'n1', type: 'navigate', url: recordedEntry?.url ?? `${origin}/statements`, expect: { textVisible: 'Month' } },
          // The spec's scenario: a click without the expected result.
          { id: 's2', type: 'click', target: { locators: ['role=button'] }, effect: 'read' },
        ],
      }
      const rejected = await client.callTool({
        name: 'submit_draft',
        arguments: { recordingId, document: invalidDocument },
      })
      // Not a tool error — the errors feed the chat so it fixes them here.
      expect(rejected.isError).not.toBe(true)
      const rejection = textOf(rejected)
      expect(rejection).toContain('nothing was stored')
      expect(rejection).toContain('EXPECT_MISSING')
      expect(rejection).toContain('steps[1]')
      expect(rejection).toContain('"s2"')

      const draftsAfterInvalid = await sql('SELECT id FROM connector_drafts WHERE recording_id = $1', [recordingId])
      expect(draftsAfterInvalid, 'an invalid draft stores nothing').toHaveLength(0)

      /* ----------------------------------------------------------- */
      /* 7e. A VALID draft: sent to the extension, the row exists.     */
      /* ----------------------------------------------------------- */
      const validDocument: WorkflowDocument = {
        id: workflowId,
        schema: '1.0',
        version: 1,
        name: DRAFT_NAME,
        kind: 'fetch',
        permissions: { domains: [E2E_DOMAIN], writes: false },
        inputs: {},
        steps: [
          {
            id: 'n1',
            type: 'navigate',
            url: recordedEntry?.url ?? `${origin}/statements`,
            expect: { textVisible: 'Month' },
          },
        ],
      }
      const submitted = await client.callTool({
        name: 'submit_draft',
        arguments: { recordingId, document: validDocument },
      })
      expect(submitted.isError).not.toBe(true)
      const answer = textOf(submitted)
      expect(answer).toContain('sent to your extension; approve it there')
      expect(answer).toContain(DRAFT_NAME)

      interface DraftRow extends QueryResultRow {
        id: string
        workflow_client_id: string
        document: { id?: string; name?: string }
      }
      const draftRows = await pollFor<DraftRow[]>(
        'the connector_drafts row for the valid submit',
        () => sql<DraftRow>('SELECT id, workflow_client_id, document FROM connector_drafts WHERE recording_id = $1', [recordingId]),
        (rows) => rows.length === 1,
        10_000,
      )
      expect(draftRows[0]?.workflow_client_id).toBe(workflowId)
      expect(draftRows[0]?.document?.id).toBe(workflowId)
    } finally {
      await client.close().catch(() => undefined)
    }

    /* ------------------------------------------------------------- */
    /* 8. The pull: a service-worker restart is the harness's contact   */
    /*    trigger (the watch spec's seam) — the panel's poll revives a  */
    /*    fresh worker, whose onWorkerStart heartbeats the backend;     */
    /*    the reply's pendingDrafts drives the REAL pull → device       */
    /*    validation → import as an UNAPPROVED version → ack.           */
    /* ------------------------------------------------------------- */

    await restartBackgroundWorker(context)

    // The imported draft in the workflow store: an unapproved version with
    // the connector provenance (task 4.3) and NO approval record.
    const store = await pollFor<ConnectorWorkflowStoreMirror>(
      'the connector draft imported as an unapproved version',
      async () => (await readStorage<ConnectorWorkflowStoreMirror>(panel, 'workflows')) ?? {},
      (value) => value[workflowId]?.versions?.['1']?.doc !== undefined,
      60_000,
    )
    const imported = store[workflowId]
    expect(imported?.origin, 'the provenance source marks the record origin').toBe('ai')
    expect(imported?.activeVersion, 'an unapproved draft activates nothing').toBeUndefined()
    expect(Object.keys(imported?.approvals ?? {}), 'no approval record exists').toHaveLength(0)
    expect(imported?.versions?.['1']?.provenance, 'task 4.3: the connector route rides the provenance').toEqual({
      source: 'ai',
      route: 'connector',
    })
    expect(imported?.versions?.['1']?.doc?.id).toBe(workflowId)
    expect(imported?.versions?.['1']?.doc?.name).toBe(DRAFT_NAME)

    // The panel's approval surface (the task's "shows approval"): the
    // workflow's card offers the unapproved draft version's Review button —
    // the SAME surface an approval-screen draft hands to. The draft stays
    // UNAPPROVED: the chat can never approve (the teaching-loop rule).
    // The panel still sits on route C's shared stage — back to the status
    // view first (the stage's own affordance).
    await panel.getByRole('button', { name: 'Done', exact: true }).click()
    await openPanelPage(panel, 'Workflows')
    const workflowRow = panel.locator('section[aria-label="Workflows"] .workflow-row', { hasText: DRAFT_NAME })
    await expect(workflowRow).toBeVisible({ timeout: 20_000 })
    await expect(workflowRow.getByRole('button', { name: 'Review', exact: true })).toBeVisible()

    // The ack reached the server: the draft row is deleted immediately, and
    // the FIRST ack tombstoned the recording for the chat's fix window.
    await pollFor<DraftRowLike[]>(
      'the connector_drafts row deleted by the ack',
      () => sql<DraftRowLike>('SELECT id FROM connector_drafts WHERE recording_id = $1', [recordingId]),
      (rows) => rows.length === 0,
      15_000,
    )
    interface TombstonedRow extends QueryResultRow {
      deleted_at: Date | null
    }
    const tombstone = await pollFor<TombstonedRow[]>(
      'the shared recording tombstoned by the first ack (the +1h grace)',
      () => sql<TombstonedRow>('SELECT deleted_at FROM shared_recordings WHERE id = $1', [recordingId]),
      (rows) => rows.length === 1 && rows[0]?.deleted_at !== null,
      10_000,
    )
    const deletedAt = tombstone[0]!.deleted_at as unknown as Date
    const deletedAtMs = new Date(deletedAt).getTime()
    expect(deletedAtMs, 'the tombstone sits inside the ack+1h grace window').toBeGreaterThan(Date.now())
    expect(deletedAtMs, 'the grace is one hour, not a day').toBeLessThan(Date.now() + 2 * 60 * 60 * 1000)

    /* ------------------------------------------------------------- */
    /* 9. The sweep: the REAL scheduled job collects the tombstone.     */
    /*                                                                  */
    /*    The harness has no time-faking seam, so the sweep's clock     */
    /*    stays real: the one grace hour is collapsed by shifting the   */
    /*    ROW's tombstone into the past (test-side data — the same      */
    /*    power the backend's own tests use on counters), and the       */
    /*    every-minute cron registered at boot runs the real            */
    /*    runConnectorRetention in the real server process. The log     */
    /*    line names which pass did the deletion.                       */
    /* ------------------------------------------------------------- */

    await sql(`UPDATE shared_recordings SET deleted_at = now() - interval '5 minutes' WHERE id = $1`, [recordingId])

    await pollFor<SharedRecordingRow[]>(
      'the scheduled connector-retention sweep hard-deleting the tombstoned recording',
      () => sql<SharedRecordingRow>('SELECT id FROM shared_recordings WHERE id = $1', [recordingId]),
      (rows) => rows.length === 0,
      150_000,
    )
    // The proof this was the SWEEP (not some other writer): its log line,
    // with the tombstone pass's real count.
    await pollFor<string | null>(
      'the connector-retention sweep log line naming the tombstoned recording',
      async () => server.output().match(/\[jobs:connector-retention\] recordings tombstoned=1 /)?.[0] ?? null,
      (line) => line !== null,
      10_000,
    )
    // The recording's drafts cascade with it (there were none left — the ack
    // deleted them; the sweep must not resurrect anything).
    const draftsAfterSweep = await sql('SELECT id FROM connector_drafts WHERE recording_id = $1', [recordingId])
    expect(draftsAfterSweep).toHaveLength(0)

    /* ------------------------------------------------------------- */
    /* 10. Revocation (the Settings path, over the web session): the    */
    /*     next tool call surfaces the SDK's UnauthorizedError.         */
    /* ------------------------------------------------------------- */

    const revoke = await backendFetch(`/api/v1/connector/apps/${encodeURIComponent(clientId!)}`, {
      method: 'DELETE',
      headers: { cookie: sessionCookie },
    })
    expect(revoke.status).toBe(200)

    // A NEW client is the cleanest proof: the transport's 401 on the
    // initialize (the provider has no refresh path) is the typed error.
    const revokedClient = modernClient()
    await expect(
      revokedClient.connect(
        new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`), {
          authProvider: { token: async () => accessToken },
        }),
      ),
    ).rejects.toBeInstanceOf(UnauthorizedError)
    await revokedClient.close().catch(() => undefined)
    })

  test('the ChatGPT callback (task 2.5): DCR → authorize with PKCE → vendor-led consent → token → refresh rotation → submit_draft → the unapproved draft import', async ({
    runnerExtension: extension,
    portal,
  }) => {
    test.skip(!db || !backend, 'Postgres unreachable — the beforeAll skip note says how to run this spec')
    const database = db as E2eDatabase
    const server = backend as BackendProcess

    async function sql<T extends QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
      return (await database.pool.query(text, values)).rows as T[]
    }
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
    const backendFetch = (path: string, init?: RequestInit): Promise<Response> =>
      fetch(`${server.baseUrl}${path}`, init)

    // The STABLE ChatGPT callback (decision-log 019): the RFC 9207 rule is
    // what makes ChatGPT select it, so its `iss` is asserted on harvest.
    const CHATGPT_CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect'

    const context = extension.context

    /* ------------------------------------------------------------- */
    /* 1. Account + pairing code through the REAL HTTP API.            */
    /* ------------------------------------------------------------- */

    const userEmail = `connector-gpt-e2e-${randomUUID().slice(0, 8)}@example.com`
    const signUp = await backendFetch(
      '/api/auth/sign-up/email',
      jsonPost('/api/auth/sign-up/email', { name: 'Connector GPT E2E', email: userEmail, password: PASSWORD }),
    )
    expect(signUp.status).toBe(200)
    const verificationToken = await pollFor<string | null>(
      'the email-verification token in the console mailer log',
      async () => server.output().match(/Token: ([A-Za-z0-9_.-]+)/g)?.at(-1)?.match(/Token: ([A-Za-z0-9_.-]+)/)?.[1] ?? null,
      (token) => token !== null,
      10_000,
    )
    const verify = await backendFetch(
      `/api/auth/verify-email?token=${encodeURIComponent(verificationToken!)}&callbackURL=%2Fverified`,
    )
    expect([200, 302]).toContain(verify.status)
    const signIn = await backendFetch(
      '/api/auth/sign-in/email',
      jsonPost('/api/auth/sign-in/email', { email: userEmail, password: PASSWORD }),
    )
    expect(signIn.status).toBe(200)
    const sessionCookie = cookieHeaderOf(signIn)
    const issued = await backendFetch('/api/v1/devices/pairing-code', { method: 'POST', headers: { cookie: sessionCookie } })
    expect(issued.status).toBe(200)
    const pairing = (await issued.json()) as { code?: string }
    expect(pairing.code, 'pairing-code reply').toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/)

    /* ------------------------------------------------------------- */
    /* 2. Pair the extension (the first test's steps, compressed —     */
    /*    pairing itself is proven there).                             */
    /* ------------------------------------------------------------- */

    const panel = await openSidePanel(context, extension.extensionId)
    await writeStorage(panel, 'settings', { backendUrl: `http://${E2E_DOMAIN}:${server.port}` })
    await panel.reload()
    await openPanelPage(panel, 'Account')
    await panel.getByLabel('Pairing code').fill(pairing.code!)
    await panel.getByRole('button', { name: 'Pair', exact: true }).click()
    const settings = await pollFor<SettingsMirror>(
      'the extension storing its device token (a REAL pair)',
      async (): Promise<SettingsMirror> => (await readStorage<SettingsMirror>(panel, 'settings')) ?? {},
      (stored) => typeof stored.deviceToken === 'string' && stored.deviceToken !== '' && stored.paired === true,
      20_000,
    )
    expect(settings.deviceId).toBeTruthy()

    /* ------------------------------------------------------------- */
    /* 3. Record + share through route C (compressed from the first    */
    /*    test — the recording needs a marked input and a live share). */
    /* ------------------------------------------------------------- */

    const origin = portalUrl(portal)
    await signInPortalProfile(context, origin)
    const portalPage = await context.newPage()
    await portalPage.goto(origin)
    await expect(portalPage).toHaveURL(/\/statements$/)
    await portalPage.bringToFront()
    await openRecordForm(panel)
    await panel.getByLabel('Site to record on').fill(E2E_DOMAIN)
    await panel.getByLabel('Workflow name').fill(GPT_RECORDING_NAME)
    await panel.getByRole('button', { name: 'Record' }).click()
    await expect(panel.locator('.recorder-live')).toBeVisible({ timeout: 20_000 })
    await portalPage.goto(`${origin}/statements`)
    await portalPage.selectOption('#month-filter', MONTH)
    await portalPage.click('#search-button')
    await pollFor<RecorderSessionMirror | null>(
      'the captured select and click steps',
      async () => (await readStorage<RecorderSessionMirror | null>(panel, 'recorderSession')) ?? null,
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
    const [workflowId, recording] = Object.entries(recordings)[0] ?? ['', undefined]
    expect(workflowId).toBeTruthy()
    const selectStep = recording?.steps.find((step) => step.type === 'select')
    const marked = await panelRequest<{ ok: boolean }>(panel, {
      type: 'recorder-update-step',
      workflowId,
      stepId: selectStep?.id,
      update: { markInput: { name: 'v1', type: 'month' } },
    })
    expect(marked?.ok).toBe(true)
    await portalPage.close()

    const recordingRow = panel.locator('.recording-row', { hasText: GPT_RECORDING_NAME })
    await expect(recordingRow).toBeVisible({ timeout: 20_000 })
    await recordingRow.getByRole('button', { name: 'Open', exact: true }).click()
    await expect(panel.getByRole('button', { name: 'Draft with AI…' })).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'Draft with AI…' }).click()
    await expect(panel.getByText('Before your first draft')).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'I understand — continue' }).click()
    await expect(panel.getByText('Choose how to draft')).toBeVisible({ timeout: 20_000 })
    await panel.locator('input[name="drafting-route"][value="connector"]').check()
    await panel.locator('input[name="drafting-nothing-found"][value="succeed_empty"]').check()
    await panel.locator('input[name="drafting-several"][value="ask"]').check()
    await panel.getByRole('button', { name: 'Start drafting' }).click()
    await expect(panel.getByText('Your request is ready')).toBeVisible({ timeout: 20_000 })
    await panel.getByRole('button', { name: 'Share with your chat app' }).click()
    const sharedRows = await pollFor<Array<QueryResultRow & { id: string; text: string }>>(
      'the shared_recordings row for the ChatGPT flow',
      () => sql('SELECT id, text FROM shared_recordings'),
      (rows) => rows.length === 1,
      15_000,
    )
    const sharedRecordingId = sharedRows[0]!.id

    /* ------------------------------------------------------------- */
    /* 4. The ChatGPT side: AS metadata → DCR under the STABLE         */
    /*    callback → authorize with PKCE walked through the REAL UI.   */
    /* ------------------------------------------------------------- */

    const mcpResource = `${server.baseUrl}/mcp`
    const asMetadata = (await (
      await fetch(`${server.baseUrl}/.well-known/oauth-authorization-server`)
    ).json()) as {
      issuer?: string
      authorization_endpoint?: string
      token_endpoint?: string
      authorization_response_iss_parameter_supported?: boolean
    }
    expect(asMetadata.issuer).toBeTruthy()
    // RFC 9207 advertised — the fact that makes ChatGPT pick the stable
    // callback at all (decision-log 019; the unit tests pin the flag too).
    expect(asMetadata.authorization_response_iss_parameter_supported).toBe(true)
    const asIssuer = asMetadata.issuer!

    const dcr = await backendFetch('/api/auth/oauth2/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        redirect_uris: [CHATGPT_CALLBACK],
        client_name: 'ChatGPT',
        token_endpoint_auth_method: 'none',
      }),
    })
    expect(dcr.status).toBe(201)
    const gptClientId = ((await dcr.json()) as { client_id?: string }).client_id
    expect(gptClientId).toBeTruthy()

    const { verifier, challenge } = pkce()
    const state = randomBytes(12).toString('base64url')
    const authorizeUrl = new URL(asMetadata.authorization_endpoint!)
    authorizeUrl.searchParams.set('client_id', gptClientId!)
    authorizeUrl.searchParams.set('redirect_uri', CHATGPT_CALLBACK)
    authorizeUrl.searchParams.set('response_type', 'code')
    authorizeUrl.searchParams.set('scope', 'drafting offline_access')
    authorizeUrl.searchParams.set('state', state)
    authorizeUrl.searchParams.set('code_challenge', challenge)
    authorizeUrl.searchParams.set('code_challenge_method', 'S256')
    authorizeUrl.searchParams.set('resource', mcpResource)

    // The chatgpt.com callback: intercepted in the test browser (the browser
    // must never reach the real vendor).
    const harvested: HarvestedCallback = { url: null }
    await context.route('https://chatgpt.com/**', (route) => {
      harvested.url = route.request().url()
      return route.fulfill({ status: 200, contentType: 'text/plain', body: 'connector e2e chatgpt callback' })
    })

    const chatPage = await context.newPage()
    await chatPage.goto(authorizeUrl.toString())
    await expect(chatPage).toHaveURL(/\/signin\?/)
    await expect(chatPage.getByLabel('Email')).toBeVisible({ timeout: 15_000 })
    await chatPage.getByLabel('Email').fill(userEmail)
    await chatPage.getByLabel('Password').fill(PASSWORD)
    await chatPage.getByRole('button', { name: 'Sign in' }).click()

    // The vendor-led consent page (task 3.1): the chatgpt.com callback
    // names ChatGPT — never the registered name as the lead.
    await chatPage.waitForURL(/\/connector\/consent\?/, { timeout: 30_000 })
    await expect(chatPage.getByRole('heading', { name: 'Connect ChatGPT?' })).toBeVisible({ timeout: 15_000 })
    await expect(chatPage.getByText('ChatGPT wants to draft workflows for you', { exact: false })).toBeVisible()
    await expect(chatPage.getByText(/go back to chatgpt\.com/)).toBeVisible()

    await chatPage.getByRole('button', { name: 'Allow' }).click()
    await pollFor<string | null>(
      'the authorization code harvested from the intercepted chatgpt.com callback',
      async () => harvested.url,
      (url) => url !== null,
      15_000,
    )
    const callbackUrl = new URL(harvested.url!)
    expect(callbackUrl.origin + callbackUrl.pathname).toBe(CHATGPT_CALLBACK)
    expect(callbackUrl.searchParams.get('state')).toBe(state)
    expect(callbackUrl.searchParams.get('iss'), 'RFC 9207 issuer identification').toBe(asIssuer)
    const code = callbackUrl.searchParams.get('code')
    expect(code).toBeTruthy()
    await chatPage.close()

    /* ------------------------------------------------------------- */
    /* 5. Token exchange, then REFRESH ROTATION: a refresh grants a    */
    /*    FRESH pair (the reuseInterval-0 rotation the unit tests      */
    /*    pin, proven here against the real process).                  */
    /* ------------------------------------------------------------- */

    const formToken = (form: Record<string, string>): Promise<Response> =>
      backendFetch('/api/auth/oauth2/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(form).toString(),
      })

    const tokenResponse = await formToken({
      grant_type: 'authorization_code',
      client_id: gptClientId!,
      code: code!,
      redirect_uri: CHATGPT_CALLBACK,
      code_verifier: verifier,
      resource: mcpResource,
    })
    expect(tokenResponse.status).toBe(200)
    const tokens = (await tokenResponse.json()) as { access_token?: string; refresh_token?: string }
    expect(tokens.access_token).toBeTruthy()
    expect(tokens.refresh_token).toBeTruthy()

    const rotatedResponse = await formToken({
      grant_type: 'refresh_token',
      client_id: gptClientId!,
      refresh_token: tokens.refresh_token!,
      resource: mcpResource,
    })
    expect(rotatedResponse.status).toBe(200)
    const rotated = (await rotatedResponse.json()) as { access_token?: string; refresh_token?: string }
    expect(rotated.access_token).toBeTruthy()
    expect(rotated.refresh_token, 'rotation issues a NEW refresh token').not.toBe(tokens.refresh_token)
    const accessToken = rotated.access_token!

    /* ------------------------------------------------------------- */
    /* 6. The four tools over the REAL protocol, with the task-2.3     */
    /*    annotations, then a VALID submit_draft.                      */
    /* ------------------------------------------------------------- */

    const client = modernClient()
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/mcp`), {
        authProvider: { token: async () => accessToken },
      }),
    )
    try {
      const { tools } = await client.listTools()
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        'get_drafting_guide',
        'get_recording',
        'list_shared_recordings',
        'submit_draft',
      ])
      // The annotations (task 2.3): three readers read-only, submit_draft not.
      const byName = new Map(tools.map((tool) => [tool.name, tool]))
      for (const reader of ['list_shared_recordings', 'get_recording', 'get_drafting_guide']) {
        expect(byName.get(reader)?.annotations?.readOnlyHint, reader).toBe(true)
      }
      expect(byName.get('submit_draft')?.annotations?.readOnlyHint).toBe(false)

      const submitted = await client.callTool({
        name: 'submit_draft',
        arguments: {
          recordingId: sharedRecordingId,
          document: {
            id: workflowId,
            schema: '1.0',
            version: 1,
            name: GPT_DRAFT_NAME,
            kind: 'fetch',
            permissions: { domains: [E2E_DOMAIN], writes: false },
            inputs: {},
            steps: [
              {
                id: 'n1',
                type: 'navigate',
                url: `${origin}/statements`,
                expect: { textVisible: 'Month' },
              },
            ],
          },
        },
      })
      expect(submitted.isError).not.toBe(true)
      expect(textOf(submitted)).toContain('sent to your extension; approve it there')

      await pollFor<Array<QueryResultRow & { workflow_client_id: string }>>(
        'the connector_drafts row for the ChatGPT submit',
        () => sql('SELECT workflow_client_id FROM connector_drafts WHERE recording_id = $1', [sharedRecordingId]),
        (rows) => rows.length === 1,
        10_000,
      )
    } finally {
      await client.close().catch(() => undefined)
    }

    /* ------------------------------------------------------------- */
    /* 7. The pull: a service-worker restart heartbeats, pulls the     */
    /*    ChatGPT-submitted draft, imports it as an UNAPPROVED version */
    /*    with the connector provenance — the SAME path Claude uses.   */
    /* ------------------------------------------------------------- */

    await restartBackgroundWorker(context)
    const store = await pollFor<ConnectorWorkflowStoreMirror>(
      'the ChatGPT draft imported as an unapproved version',
      async () => (await readStorage<ConnectorWorkflowStoreMirror>(panel, 'workflows')) ?? {},
      (value) => value[workflowId]?.versions?.['1']?.doc !== undefined,
      60_000,
    )
    const imported = store[workflowId]
    expect(imported?.origin).toBe('ai')
    expect(imported?.activeVersion, 'an unapproved draft activates nothing').toBeUndefined()
    expect(Object.keys(imported?.approvals ?? {})).toHaveLength(0)
    expect(imported?.versions?.['1']?.provenance).toEqual({ source: 'ai', route: 'connector' })
    expect(imported?.versions?.['1']?.doc?.name).toBe(GPT_DRAFT_NAME)

    await panel.getByRole('button', { name: 'Done', exact: true }).click()
    await openPanelPage(panel, 'Workflows')
    const workflowRow = panel.locator('section[aria-label="Workflows"] .workflow-row', { hasText: GPT_DRAFT_NAME })
    await expect(workflowRow).toBeVisible({ timeout: 20_000 })
    await expect(workflowRow.getByRole('button', { name: 'Review', exact: true })).toBeVisible()
  })

  /* ------------------------------------------------------------------ */
  /* Helpers (the established spec patterns, self-contained)             */
  /* ------------------------------------------------------------------ */

  /**
   * Pre-authenticates the BROWSER PROFILE against this test's portal (the
   * attachments spec's signInPortalProfile): the recording's capture tab
   * shares the profile, so the recorded flow lands signed-in with no
   * sign-in preamble in the recording.
   */
  async function signInPortalProfile(context: BrowserContext, portalOrigin: string): Promise<void> {
    const page = await context.newPage()
    await page.goto(`${portalOrigin}/signin`)
    await fillPortalSignIn(page)
    await page.waitForURL('**/statements')
    await page.close()
  }

  /**
   * Restart the extension's MV3 background service worker WITHOUT tearing
   * down the browser (the watch spec's restartBackgroundWorker): the
   * worker's CDP target is closed (the same death an idle MV3 worker
   * suffers), and the open panel's status poll revives a FRESH one — whose
   * onWorkerStart runs the REAL heartbeat. Proof of the restart: a marker
   * planted in the OLD worker's in-memory global MUST be gone from the
   * worker getBackground hands back.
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
})

interface DraftRowLike extends QueryResultRow {
  id: string
}
