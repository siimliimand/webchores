import { randomUUID } from 'node:crypto'

import type { QueryResultRow } from 'pg'

import type { WorkflowDocument } from '@bwa/workflow-schema'

import { expect, test } from '../support/fixtures.js'
import {
  createE2eDatabase,
  isDatabaseReachable,
  spawnBackend,
  type BackendProcess,
  type E2eDatabase,
} from '../support/backend.js'
import { portalUrl, restoreRealDownloadBehavior } from '../support/harness.js'
import {
  E2E_DOMAIN,
  approveViaBackground,
  fillPortalSignIn,
  importViaBackground,
  openPanelPage,
  openSidePanel,
  panelRequest,
  pollFor,
  readStorage,
  validateWorkflowAgainstSchema,
  writeStorage,
  type OutboxEntryMirror,
  type RunHistoryRecord,
} from '../support/runner.js'
import type { BrowserContext, Page } from 'playwright'

/**
 * The attachment feature FULL STACK (add-email-file-attachments task 3.5):
 * a real fetch download on the fixture portal keeps its bytes in the
 * extension's offscreen store, an `attachment-upload` entry rides the outbox
 * behind the run-result entry, one flush uploads it to the REAL backend
 * process (`tsx src/main.ts`, console mailer, jobs on, throwaway Postgres),
 * the run-notice email waits for the file, attaches it, and the row is
 * deleted again (send-then-delete).
 *
 * Layers asserted (design decisions 2/3 + file-capture baseline):
 * - the outbox carries exactly `run-result` then `attachment-upload`, and
 *   both are GONE after the flush (the entry is the once-token);
 * - exactly ONE run_attachments row exists per (run, step) — the backend's
 *   idempotency key — and it is deleted once the provider accepts;
 * - the console mailer's stdout names the attachment: `attachment "<file>" (<N> bytes)`;
 * - email_log shows the notice `sent` TO THE ACCOUNT'S USER EMAIL, and
 *   runs.notice_sent_at is set;
 * - the extension's offscreen store no longer holds the bytes (a
 *   get-attachment probe answers found:false — absence of pending entries is
 *   asserted unconditionally, the deep IndexedDB probe is best-effort).
 *
 * The database gate (CI has no Postgres): when the dev server is unreachable
 * the suite skips LOUDLY instead of failing (the spirit of
 * apps/backend/tests/database-skip.test.ts). Locally `pnpm e2e` runs it for
 * real.
 */

test.describe('extension attachments (full stack)', () => {
  test.setTimeout(180_000)

  /** The account password (throwaway account on a throwaway database). */
  const PASSWORD = 'correct-horse-battery'
  const STEP_ID = 'dl'
  const SAVE_AS = 'attachment-e2e-statement.pdf'
  /** The doc's approval-screen subject — NOT the notice email's subject (the backend composes its own). */
  const DOC_SUBJECT = 'Your January statement is attached'

  let db: E2eDatabase | null = null
  let backend: BackendProcess | null = null
  /** The fixture portal origin of the CURRENT test (mirrors the downloads spec). */
  let portalOrigin = ''

  /** The slice of the extension's DeviceSettings the pairing assertions read. */
  interface SettingsMirror {
    deviceToken?: string
    deviceId?: string
    paired?: boolean
    lastSyncError?: string
  }

  test.beforeAll(async () => {
    // The hook's own budget (DB create + migrations + backend boot).
    test.setTimeout(120_000)
    if (!(await isDatabaseReachable())) {
      // The loud sentinel: CI and DB-less machines skip, everyone else runs.
      console.log(
        '\n' +
          '====================================================================\n' +
          '[e2e] SKIPPING extension-attachments.spec.ts: no Postgres at\n' +
          '[e2e] ' + 'postgres://bwa:bwa@localhost:54321 (override: E2E_DATABASE_URL).\n' +
          '[e2e] The spec needs the REAL backend + a throwaway database.\n' +
          '[e2e] Start one: docker compose -f apps/backend/docker-compose.dev.yml up -d postgres\n' +
          '====================================================================',
      )
      test.skip(
        true,
        'Postgres unreachable at postgres://bwa:bwa@localhost:54321 — the full-stack attachment spec needs a real backend + database',
      )
      return
    }
    db = await createE2eDatabase()
    backend = await spawnBackend({ databaseUrl: db.url })
  })

  test.afterAll(async () => {
    await backend?.stop()
    await db?.drop()
  })

  test('fetch download → attachment upload → notice email carries the file, then send-then-delete', async ({
    runnerExtension: extension,
    portal,
  }) => {
    test.skip(!db || !backend, 'Postgres unreachable — the beforeAll skip note says how to run this spec')
    const database = db as E2eDatabase
    const server = backend as BackendProcess

    async function sql<T extends QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> {
      return (await database.pool.query(text, values)).rows as T[]
    }

    async function backendFetch(path: string, init?: RequestInit): Promise<Response> {
      return fetch(`${server.baseUrl}${path}`, init)
    }

    /* ------------------------------------------------------------- */
    /* 1. Account + pairing code through the REAL HTTP API             */
    /* ------------------------------------------------------------- */

    const userEmail = `attachment-e2e-${randomUUID().slice(0, 8)}@example.com`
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

    const signUp = await backendFetch(
      '/api/auth/sign-up/email',
      jsonPost('/api/auth/sign-up/email', { name: 'Attachment E2E', email: userEmail, password: PASSWORD }),
    )
    expect(signUp.status).toBe(200)

    // The console mailer logged the verification email into the captured
    // stdout — the token is exactly what apps/backend's auth-flow tests read
    // from mailer.sent.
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

    const issued = await backendFetch('/api/v1/devices/pairing-code', { method: 'POST', headers: { cookie: sessionCookie } })
    expect(issued.status).toBe(200)
    const pairing = (await issued.json()) as { code?: string }
    expect(pairing.code, 'pairing-code reply').toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/)

    /* ------------------------------------------------------------- */
    /* 2. Pair the EXTENSION through its own side-panel pair form      */
    /* ------------------------------------------------------------- */

    // The backend must be reachable FROM THE EXTENSION: the test browser maps
    // portal.e2e.test → 127.0.0.1 (--host-resolver-rules) and the e2e build
    // grants *://*.portal.e2e.test/* at install time (any port; ports do not
    // affect match patterns), so the service worker's fetch to this origin is
    // CORS-free — the same hostname the run pages already use. settings
    // .backendUrl is the extension's documented override seam.
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await writeStorage(panel, 'settings', { backendUrl: `http://${E2E_DOMAIN}:${server.port}` })
    await panel.reload()

    await openPanelPage(panel, 'Account')
    await panel.getByLabel('Pairing code').fill(pairing.code!)
    await panel.getByRole('button', { name: 'Pair', exact: true }).click()

    const settings = await pollFor(
      'the extension storing its device token (a REAL pair)',
      async (): Promise<SettingsMirror> =>
        (await readStorage<SettingsMirror>(panel, 'settings')) ?? {},
      (stored) => typeof stored.deviceToken === 'string' && stored.deviceToken !== '' && stored.paired === true,
      20_000,
    )
    expect(settings.deviceId, 'the backend-assigned device id').toBeTruthy()
    expect(settings.lastSyncError, 'the pair-time flush must not fail').toBeUndefined()
    await expect(panel.locator('.account-card strong', { hasText: 'Paired' })).toBeVisible({ timeout: 15_000 })

    /* ------------------------------------------------------------- */
    /* 3. The workflow: navigate → download (fetch) → email_notice     */
    /*    with attach: <download step>                                 */
    /* ------------------------------------------------------------- */

    portalOrigin = portalUrl(portal)

    // The /files/* routes need the portal session: pre-authenticate the
    // BROWSER PROFILE (the run's automation tab shares it) — same shape as
    // the download specs.
    await signInPortalProfile(extension.context)

    await restoreRealDownloadBehavior(extension.context)

    const doc: WorkflowDocument = validateWorkflowAgainstSchema({
      id: 'e2e_attachment_notice',
      schema: '1.0',
      version: 1,
      name: 'Attachment notice workflow',
      kind: 'fetch',
      permissions: { domains: [E2E_DOMAIN], writes: false },
      inputs: {},
      steps: [
        { id: 'n1', type: 'navigate', url: `${portalOrigin}/statements`, expect: { textVisible: 'Month' } },
        {
          id: STEP_ID,
          type: 'download',
          effect: 'read',
          // Row-scoped: the statements table has one "Download" link per row.
          target: {
            locators: ['role=link[name="Download"]', 'text=Download'],
            within: { role: 'row', containsText: 'January 2026' },
          },
          saveAs: SAVE_AS,
          expect: { mime: 'application/pdf', minBytes: 200 },
        },
        { id: 'out', type: 'output', kind: 'email_notice', to: 'owner', subject: DOC_SUBJECT, attach: STEP_ID },
      ],
    })

    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, doc.version)

    // REAL-PATH PRECONDITION (not a shim): the extension backs the workflow up
    // to the account on a 30 s debounce (BACKUP_SYNC_DEBOUNCE_MS), and the
    // backend's attach-aware notice reads the workflow's LATEST synced doc at
    // ingest time. A real session approves long before the run happens; this
    // spec waits for the synced version row the same way, so the run result
    // is ingested with the doc in place (otherwise the notice legitimately
    // goes out un-attached and the file would follow separately).
    await pollFor<unknown[]>(
      'the workflow version reaching the account backup (the 30 s backup-sync debounce)',
      () =>
        sql(
          `SELECT wv.version FROM workflow_versions wv JOIN workflows w ON w.id = wv.workflow_id WHERE w.client_id = $1`,
          [doc.id],
        ),
      (rows) => rows.length >= 1,
      45_000,
    )

    const runReply = await panelRequest<{ ok?: boolean; error?: string }>(panel, {
      type: 'run-on-demand',
      workflowId: doc.id,
    })
    expect(runReply?.ok, runReply?.error).toBe(true)

    const isTerminal = (record: RunHistoryRecord): boolean =>
      record.workflowId === doc.id && record.state.status !== 'queued' && record.state.status !== 'running'
    const history = await pollFor<RunHistoryRecord[]>(
      `a terminal history entry for ${doc.id}`,
      async () => (await readStorage<RunHistoryRecord[]>(panel, 'runHistory')) ?? [],
      (records) => records.some(isTerminal),
      60_000,
    )
    const terminal = history.filter(isTerminal).at(-1)
    expect(terminal?.state.status, JSON.stringify(terminal?.state.failure)).toBe('succeeded')
    const runId = terminal?.runId ?? ''
    expect(runId).not.toBe('')

    // The outbox holds the result FIRST, then the file — the pinned queue
    // order the notice's wait depends on.
    interface AttachmentOutboxMirror extends OutboxEntryMirror {
      kind: 'attachment-upload'
      runId: string
      stepId: string
      filename: string
      mime: string
      sizeBytes: number
    }
    const outboxBefore = (await readStorage<OutboxEntryMirror[]>(panel, 'resultOutbox')) ?? []
    expect(outboxBefore.map((entry) => entry.kind ?? 'run-result')).toEqual(['run-result', 'attachment-upload'])
    const attachmentEntry = outboxBefore[1] as AttachmentOutboxMirror
    expect(attachmentEntry.runId).toBe(runId)
    expect(attachmentEntry.stepId).toBe(STEP_ID)
    expect(attachmentEntry.filename).toBe(SAVE_AS)
    expect(attachmentEntry.mime).toBe('application/pdf')
    expect(attachmentEntry.sizeBytes).toBeGreaterThan(0)

    /* ------------------------------------------------------------- */
    /* 4. The flush: run result + attachment upload reach the backend  */
    /* ------------------------------------------------------------- */

    // "Sync now" IS the real panel request — one flush attempt that delivers
    // the result (ingest → run row + notice job) and then the file
    // (POST /api/v1/runs/attachments). No test-side shortcuts.
    const flush = await panelRequest<{ ok?: boolean; error?: string }>(panel, { type: 'sync-now' })
    expect(flush?.ok, flush?.error).toBe(true)

    interface RunRow extends QueryResultRow {
      id: string
      status: string
      notice_sent_at: Date | null
    }
    const runRows = await pollFor<RunRow[]>(
      'the backend run row for the ingested run',
      () => sql<RunRow>('SELECT id, status, notice_sent_at FROM runs WHERE client_run_id = $1', [runId]),
      (rows) => rows.length === 1,
      30_000,
    )
    expect(runRows[0]?.status).toBe('succeeded')

    interface AttachmentRow extends QueryResultRow {
      filename: string
      mime: string
      size: number
    }
    const attachmentRowQuery = (): Promise<AttachmentRow[]> =>
      sql<AttachmentRow>(
        `SELECT ra.filename, ra.mime, ra.size
           FROM run_attachments ra
           JOIN runs r ON r.id = ra.run_id
          WHERE r.client_run_id = $1 AND ra.step_id = $2`,
        [runId, STEP_ID],
      )
    // Exactly ONE attachment upload reached the backend: the (run, step)
    // row exists — and it is the only one.
    const attachmentRows = await pollFor<AttachmentRow[]>(
      'the run_attachments row for the uploaded file',
      attachmentRowQuery,
      (rows) => rows.length === 1,
      30_000,
    )
    const attachmentRow = attachmentRows[0]
    expect(attachmentRow?.filename).toBe(SAVE_AS)
    expect(attachmentRow?.mime).toBe('application/pdf')
    const attachmentSize = attachmentRow?.size
    expect(attachmentSize, 'the stored byte size').toBeGreaterThan(0)

    /* ------------------------------------------------------------- */
    /* 5. The notice: waits for the file, attaches it, send-then-delete */
    /* ------------------------------------------------------------- */

    // First attempt is +15 s after the ingest (the attach workflow's delayed
    // enqueue) or the first 'wait' re-poll — well inside this budget.
    interface EmailRow extends QueryResultRow {
      recipient: string
      status: string
      subject: string
    }
    const emailRows = await pollFor<EmailRow[]>(
      'the SENT run-notice email_log row',
      () =>
        sql<EmailRow>(
          `SELECT recipient, status, subject FROM email_log WHERE recipient = $1 AND kind = 'run-notice'`,
          [userEmail],
        ),
      (rows) => rows.some((row) => row.status === 'sent'),
      90_000,
    )
    const sentEmail = emailRows.find((row) => row.status === 'sent')
    // The notice went to the CREATED USER'S email (recipient = the account's user.email).
    expect(sentEmail?.recipient).toBe(userEmail)

    // runs.notice_sent_at set (the durable marker)…
    const runAfterSend = await sql<RunRow>('SELECT id, status, notice_sent_at FROM runs WHERE client_run_id = $1', [runId])
    expect(runAfterSend[0]?.notice_sent_at, 'runs.notice_sent_at').not.toBeNull()

    // …and send-then-delete: the file row is GONE once the provider accepted.
    // The worker's email_log insert, notice_sent_at update and the deletion
    // are sequential awaits — poll rather than race the milliseconds between
    // 'sent' appearing and the cleanup.
    await pollFor<AttachmentRow[]>(
      'the run_attachments row being deleted after the accepted notice',
      attachmentRowQuery,
      (rows) => rows.length === 0,
      10_000,
    )

    // The console mailer's attachment line, byte-exact (captured stdout).
    expect(attachmentSize).toBeDefined()
    expect(server.output()).toContain(`attachment "${SAVE_AS}" (${attachmentSize} bytes)`)

    /* ------------------------------------------------------------- */
    /* 6. The extension side: nothing pending, no bytes left behind    */
    /* ------------------------------------------------------------- */

    // The outbox no longer holds EITHER entry (both delivered; the
    // attachment entry is the upload's once-token).
    await pollFor<OutboxEntryMirror[]>(
      'the outbox draining after the flush',
      async () => (await readStorage<OutboxEntryMirror[]>(panel, 'resultOutbox')) ?? [],
      (entries) => entries.length === 0,
      15_000,
    )
    // The stored ref was consumed at record time — nothing waits for a retry.
    const storedRefs = (await readStorage<Record<string, unknown>>(panel, 'storedAttachments')) ?? {}
    expect(storedRefs[runId], 'the stored attachment ref for the run').toBeUndefined()

    // The offscreen store's copy was deleted after the 2xx: a real
    // get-attachment probe into the offscreen document answers found:false.
    // (The document may legitimately be gone after delivery — a reply is
    // then unobtainable and the absence-of-pending-entries assertions above
    // carry the claim; the probe is best-effort by design.)
    const offscreenProbe = await probeOffscreenAttachment(panel, runId, STEP_ID)
    if (offscreenProbe !== null) {
      expect(offscreenProbe.found, 'the offscreen attachment copy after delivery').toBe(false)
    } else {
      test.info().annotations.push({
        type: 'note',
        description: 'the offscreen document answered no get-attachment probe (shut down after delivery)',
      })
    }

    // The Account section's truth: paired, nothing pending, no sync error.
    const delivery = await panelRequest<{
      status?: { paired?: boolean; pendingCount?: number; lastSyncError?: string | null }
    }>(panel, { type: 'get-delivery-status' })
    expect(delivery?.status?.paired).toBe(true)
    expect(delivery?.status?.pendingCount).toBe(0)
    expect(delivery?.status?.lastSyncError ?? null).toBeNull()
  })

  /**
   * The offscreen store, probed THROUGH the extension's own messaging: the
   * same `get-attachment` request the flush loop uses, sent from an extension
   * page. Retries past foreign replies (the background's protocol router
   * answers unknown types too) and returns null when the offscreen document
   * never answered — never a fake "deleted".
   */
  async function probeOffscreenAttachment(page: Page, runId: string, stepId: string): Promise<{ found: boolean } | null> {
    return page.evaluate(async ({ runId, stepId }) => {
      for (let attempt = 0; attempt < 8; attempt++) {
        let reply: unknown = null
        try {
          reply = await chrome.runtime.sendMessage({ type: 'get-attachment', runId, stepId })
        } catch {
          reply = null
        }
        if (
          reply !== null &&
          typeof reply === 'object' &&
          (reply as { type?: unknown }).type === 'get-attachment-result'
        ) {
          return { found: (reply as { found?: unknown }).found === true }
        }
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
      return null
    }, { runId, stepId })
  }

  /**
   * Pre-authenticates the BROWSER PROFILE against this test's portal (the
   * run's automation tab shares the profile, so the download step's session
   * cookie rides along) — the same shape as the download specs.
   */
  async function signInPortalProfile(context: BrowserContext): Promise<void> {
    const page = await context.newPage()
    await page.goto(`${portalOrigin}/signin`)
    await fillPortalSignIn(page)
    await page.waitForURL('**/statements')
    await page.close()
  }
})
