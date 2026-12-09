import { expect, test } from '../support/fixtures.js'
import { getBackground, portalUrl, restoreRealDownloadBehavior } from '../support/harness.js'
import {
  enableImportDevFlag,
  importViaBackground,
  approveViaBackground,
  openSidePanel,
  panelRequest,
  pollFor,
  readStorage,
  validateWorkflowAgainstSchema,
  type RunHistoryRecord,
  type WorkflowStoreMirror,
} from '../support/runner.js'
import type { BrowserContext, Page } from 'playwright'
import type { WorkflowDocument, WorkflowStep } from '@bwa/workflow-schema'

/**
 * The download step against the fixture portal (task 7.8): each of the three
 * methods end to end in the e2e auto-grant build — the REAL hooks over the
 * REAL chrome.downloads (granted at install time in the e2e build, see
 * e2e/README.md), the MAIN-world blob catcher, the onDeterminingFilename
 * rename, the MIME assertion failure on the broken.pdf scenario, the
 * interrupted download, and the overwrite-on-conflict restart. Files are
 * asserted through `chrome.downloads.search` IN THE SERVICE WORKER — never
 * through the filesystem (the baseline's "no disk reads" and the test-side
 * equivalent: we read exactly what the runner reports).
 */

test.describe('extension downloads', () => {
  test.setTimeout(180_000)

  /** One chrome.downloads entry as read back in the service worker. */
  interface DownloadItemMirror {
    id: number
    filename?: string
    mime?: string
    state?: string
    totalBytes?: number
    error?: string
  }

  /** Everything the download specs assert on, read in the CURRENT worker. */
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
        error: item.error,
      }))
    })
  }

  function completedAt(items: DownloadItemMirror[], filenameSuffix: string): DownloadItemMirror | undefined {
    return items.find((item) => item.state === 'complete' && (item.filename ?? '').endsWith(filenameSuffix))
  }

  /* ---------------------------------------------------------------- */
  /* The document shape shared by every spec                          */
  /* ---------------------------------------------------------------- */

  const SITE_KEY = 'portal.e2e.test'

  interface DownloadDocOptions {
    id: string
    name: string
    /** The page the download step acts on (after the shared sign-in prefix). */
    targetPath: string
    targetText: string
    downloadStep: Extract<WorkflowStep, { type: 'download' }>
  }

  let portalOrigin = ''

  /**
   * Pre-authenticates the BROWSER PROFILE against this test's portal (the
   * run's automation tab shares the profile, so its session cookie rides
   * along). The workflow documents below therefore start directly at the
   * download page — no sign-in steps. (A workflow-side sign-in click would
   * navigate the tab mid-step and race the click step's expected check — a
   * pre-existing adapter gap outside task group 7's scope that the earlier
   * specs never exercised, because they sign in through Playwright too.)
   */
  async function signInPortal(context: BrowserContext): Promise<void> {
    const { fillPortalSignIn } = await import('../support/runner.js')
    const page = await context.newPage()
    await page.goto(`${portalOrigin}/signin`)
    await fillPortalSignIn(page)
    await page.waitForURL('**/statements')
    await page.close()
  }

  /**
   * The document shape: straight to the page carrying the download target,
   * then the step under test. NO idempotencyKey — re-running the same
   * document must RUN again (the overwrite spec depends on it).
   */
  function downloadWorkflowDoc(options: DownloadDocOptions): WorkflowDocument {
    return {
      id: options.id,
      schema: '1.0',
      version: 1,
      name: options.name,
      kind: 'fetch',
      permissions: { domains: [SITE_KEY], writes: false },
      inputs: {},
      steps: [
        { id: 'n1', type: 'navigate', url: `${portalOrigin}${options.targetPath}`, expect: { textVisible: options.targetText } },
        options.downloadStep,
      ],
    }
  }

  async function importAndApprove(panel: Page, doc: WorkflowDocument): Promise<void> {
    await importViaBackground(panel, validateWorkflowAgainstSchema(doc))
    await approveViaBackground(panel, doc.id, doc.version)
    // The approval must have recorded the OPTIONAL DOWNLOADS permission
    // (computeApprovalRequest → recordApproval): the auto-grant's
    // permissions.contains answers from THIS record. If the seam ever drops
    // optional permissions, this fails loudly here instead of every download
    // step failing the pre-run gate.
    const store = await readStorage<WorkflowStoreMirror>(panel, 'workflows')
    const approvals = store?.[doc.id]?.approvals ?? {}
    const record = Object.values(approvals)[0]
    expect(record).toBeDefined()
    expect(
      (record as { requestedOptionalPermissions?: string[] } | undefined)?.requestedOptionalPermissions,
      'the approval record must include the downloads optional permission',
    ).toContain('downloads')
  }

  /** Runs the workflow on demand and polls until a TERMINAL record exists. */
  async function runToTerminal(extension: { context: BrowserContext }, panel: Page, docId: string, minTerminalCount = 1): Promise<RunHistoryRecord> {
    const reply = await panelRequest<{ ok?: boolean; error?: string }>(panel, { type: 'run-on-demand', workflowId: docId })
    expect(reply?.ok, reply?.error).toBe(true)
    const isTerminalRecord = (r: RunHistoryRecord): boolean => r.workflowId === docId && r.state.status !== 'queued' && r.state.status !== 'running'
    const history = await pollFor<RunHistoryRecord[]>(
      `a terminal history entry for ${docId} (#${minTerminalCount})`,
      async () => (await readStorage<RunHistoryRecord[]>(panel, 'runHistory')) ?? [],
      (records) => records.filter(isTerminalRecord).length >= minTerminalCount,
    )
    const terminal = history.filter(isTerminalRecord)
    return terminal[terminal.length - 1] as RunHistoryRecord
  }

  test('plain link → fetch method: the file lands under BrowserWorkflowAutomation/ and the method is recorded', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      downloadWorkflowDoc({
        id: 'e2e_dl_fetch',
        name: 'Download: plain link (fetch)',
        targetPath: '/statements',
        targetText: 'Month',
        downloadStep: {
          id: 'dl',
          type: 'download',
          effect: 'read',
          // The statements table carries one "Download" link PER ROW —
          // ambiguous by design since harden-run-correctness 2.1 — so the
          // target is scoped to the January row (fixture page).
          target: {
            locators: ['role=link[name="Download"]', 'text=Download'],
            within: { role: 'row', containsText: 'January 2026' },
          },
          saveAs: 'statement-2026-01.pdf',
          expect: { mime: 'application/pdf', minBytes: 200 },
        },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status).toBe('succeeded')
    // The step log names the method that worked (task 7.4, engine-side).
    const dlLog = record.state.log.find((entry) => entry.stepId === 'dl')
    expect(dlLog?.warnings).toContain('download method: fetch')
    expect(dlLog?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'application/pdf' })

    // The file is on disk under the constant subfolder — via downloads.search.
    const items = await searchDownloads(extension.context)
    const saved = completedAt(items, 'BrowserWorkflowAutomation/statement-2026-01.pdf')
    expect(saved, JSON.stringify(items.map((item) => item.filename))).toBeDefined()

    // The per-site table recorded the fetch method (task 7.4).
    const table = await readStorage<Record<string, { method: string }>>(panel, 'downloadMethods')
    expect(table?.[`${SITE_KEY}|role=link[name="Download"]`]?.method).toBe('fetch')
  })

  test('script-built blob → blob-catch wins; exactly one file at the target name', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      downloadWorkflowDoc({
        id: 'e2e_dl_blob',
        name: 'Download: script-built blob (blob-catch)',
        targetPath: '/download/blob',
        targetText: 'Export',
        downloadStep: {
          id: 'dl',
          type: 'download',
          effect: 'read',
          target: { locators: ['role=button[name="Export CSV"]', 'text=Export CSV'] },
          saveAs: 'export.csv',
          expect: { mime: 'text/csv', minBytes: 50 },
        },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status).toBe('succeeded')
    const dlLog = record.state.log.find((entry) => entry.stepId === 'dl')
    expect(dlLog?.warnings).toContain('download method: blob-catch')

    const items = await searchDownloads(extension.context)
    const saved = items.filter((item) => (item.filename ?? '').endsWith('BrowserWorkflowAutomation/export.csv'))
    // Exactly ONE file at the target name: the winner's save; the page's own
    // Chrome download (the click's side effect) was cancelled and cleaned up.
    expect(saved, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toHaveLength(1)
    expect(saved[0]?.state).toBe('complete')
    // The page's download under its own name was not left behind either.
    const stray = items.filter((item) => (item.filename ?? '').endsWith('/export.csv') && !(item.filename ?? '').includes('BrowserWorkflowAutomation'))
    expect(stray, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toHaveLength(0)

    const table = await readStorage<Record<string, { method: string }>>(panel, 'downloadMethods')
    expect(table?.[`${SITE_KEY}|role=button[name="Export CSV"]`]?.method).toBe('blob-catch')
  })

  test('form post → watch method: renamed in onDeterminingFilename and completed', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    const doc = validateWorkflowAgainstSchema(
      downloadWorkflowDoc({
        id: 'e2e_dl_watch',
        name: 'Download: form post (watch)',
        targetPath: '/download/form',
        targetText: 'Reports',
        downloadStep: {
          id: 'dl',
          type: 'download',
          effect: 'read',
          target: { locators: ['role=button[name="Download report"]', 'text=Download report'] },
          saveAs: 'monthly-report.pdf',
          expect: { mime: 'application/pdf', minBytes: 200 },
        },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status).toBe('succeeded')
    const dlLog = record.state.log.find((entry) => entry.stepId === 'dl')
    expect(dlLog?.warnings).toContain('download method: watch')

    const items = await searchDownloads(extension.context)
    // This spec stays on Playwright's download behaviour (see
    // restoreRealDownloadBehavior's doc: a navigation-initiated network
    // download — the form post — never completes under the real-behaviour
    // override in this headless build), so the final NAME on disk is masked
    // to a GUID and the rename cannot be asserted here; the rename itself is
    // pinned by the hooks unit tests (the determining handler suggests the
    // BrowserWorkflowAutomation/<name> path, and the blob spec below sees
    // real Chrome naming end to end). Assert the method + completion:
    const complete = items.filter((item) => item.state === 'complete')
    expect(complete, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toHaveLength(1)

    const table = await readStorage<Record<string, { method: string }>>(panel, 'downloadMethods')
    expect(table?.[`${SITE_KEY}|role=button[name="Download report"]`]?.method).toBe('watch')
  })

  test('broken.pdf: the mime assertion fails and names the check; the run reports no success', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      downloadWorkflowDoc({
        id: 'e2e_dl_broken',
        name: 'Download: broken file (mime mismatch)',
        targetPath: '/statements',
        targetText: 'Month',
        downloadStep: {
          id: 'dl',
          type: 'download',
          effect: 'read',
          target: { locators: ['role=link[name="Broken file"]', 'text=Broken file'] },
          saveAs: 'broken-download.pdf',
          expect: { mime: 'application/pdf' },
        },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    // The server's content type lies (application/pdf over an HTML body); the
    // content-level check on the captured bytes catches it (task 7.6).
    expect(record.state.status).toBe('failed-and-notified')
    expect(record.state.failure?.code).toBe('EXPECT_MISMATCH')
    expect(record.state.failure?.message).toContain('mime')
    const dlLog = record.state.log.find((entry) => entry.stepId === 'dl')
    expect(dlLog?.checkResults).toContainEqual({ check: 'mime', passed: false, expected: 'application/pdf' })
    // No successful file claim: the run never reports the file as a result.
    expect(dlLog?.status).toBe('failed')
  })

  test('interrupted download: the step fails interrupted and no completed file is reported', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      downloadWorkflowDoc({
        id: 'e2e_dl_interrupted',
        name: 'Download: interrupted transfer',
        targetPath: '/statements',
        targetText: 'Month',
        downloadStep: {
          id: 'dl',
          type: 'download',
          effect: 'read',
          target: { locators: ['role=link[name="Interrupted file"]', 'text=Interrupted file'] },
          saveAs: 'interrupted.bin',
          expect: { mime: 'application/octet-stream' },
        },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    // The transfer dies mid-stream: interrupted, never a file claim.
    expect(record.state.status).toBe('failed-and-notified')
    expect(record.state.failure?.message).toContain('interrupted')
    const items = await searchDownloads(extension.context)
    const atTarget = items.filter((item) => (item.filename ?? '').includes('interrupted.bin'))
    // No completed (or any lingering) download at the target name: the
    // partial was cleaned up best-effort.
    expect(atTarget, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toHaveLength(0)
  })

  test('restarted run overwrites: two runs of the same download leave exactly one file', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      downloadWorkflowDoc({
        id: 'e2e_dl_overwrite',
        name: 'Download: overwrite on conflict',
        targetPath: '/statements',
        targetText: 'Month',
        downloadStep: {
          id: 'dl',
          type: 'download',
          effect: 'read',
          // Row-scoped (harden-run-correctness 2.1): the table's 12 "Download"
          // links are ambiguous without the scope.
          target: {
            locators: ['role=link[name="Download"]', 'text=Download'],
            within: { role: 'row', containsText: 'January 2026' },
          },
          saveAs: 'statement-2026-01.pdf',
          expect: { mime: 'application/pdf' },
        },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)

    // No idempotencyKey on the document: BOTH runs execute (no skip).
    const first = await runToTerminal(extension, panel, doc.id, 1)
    expect(first.state.status).toBe('succeeded')
    const second = await runToTerminal(extension, panel, doc.id, 2)
    expect(second.state.status).toBe('succeeded')
    expect(second.runId).not.toBe(first.runId)

    const items = await searchDownloads(extension.context)
    const atTarget = items.filter((item) => (item.filename ?? '').endsWith('BrowserWorkflowAutomation/statement-2026-01.pdf'))
    // The search HISTORY keeps one entry per run, but both point at the SAME
    // overwritten path — one file on disk, no "(1)" uniquify suffix.
    const distinctPaths = new Set(atTarget.map((item) => item.filename))
    expect(distinctPaths.size, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toBe(1)
    expect(atTarget.length).toBeGreaterThanOrEqual(1)
    expect(atTarget.every((item) => item.state === 'complete')).toBe(true)
    // No uniquified siblings.
    const suffixes = items.filter((item) => /statement-2026-01 \(\d+\)\.pdf$/.test(item.filename ?? ''))
    expect(suffixes).toHaveLength(0)
  })
})
