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
 * The save_page step against the fixture portal (task 7.7): the page itself
 * is the capture. The html kind saves a styled snapshot under
 * BrowserWorkflowAutomation/<name>.html, the text kind a plain-text snapshot
 * under .txt — both asserted through `chrome.downloads.search` IN THE SERVICE
 * WORKER (never the filesystem), like the download specs. The MIME and
 * minBytes assertions name the failed check on the negative paths. The tiny
 * body needed by the minBytes failure needs NO new fixture route: an absurdly
 * HIGH minBytes on the ordinary statements page is the cheapest honest way
 * to make a real snapshot fail the size check.
 */

test.describe('extension save_page', () => {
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

  const SITE_KEY = 'portal.e2e.test'

  interface SavePageDocOptions {
    id: string
    name: string
    saveAs: string
    kind?: 'html' | 'text'
    expect: Extract<WorkflowStep, { type: 'save_page' }>['expect']
  }

  let portalOrigin = ''

  /** Pre-authenticates the browser profile (the run's automation tab shares it). */
  async function signInPortal(context: BrowserContext): Promise<void> {
    const { fillPortalSignIn } = await import('../support/runner.js')
    const page = await context.newPage()
    await page.goto(`${portalOrigin}/signin`)
    await fillPortalSignIn(page)
    await page.waitForURL('**/statements')
    await page.close()
  }

  /** Straight to the statements page, then the save_page step under test. */
  function savePageWorkflowDoc(options: SavePageDocOptions): WorkflowDocument {
    const step: Extract<WorkflowStep, { type: 'save_page' }> = {
      id: 'save_it',
      type: 'save_page',
      saveAs: options.saveAs,
      expect: options.expect,
    }
    if (options.kind !== undefined) step.kind = options.kind
    return {
      id: options.id,
      schema: '1.0',
      version: 1,
      name: options.name,
      kind: 'fetch',
      permissions: { domains: [SITE_KEY], writes: false },
      inputs: {},
      steps: [
        { id: 'n1', type: 'navigate', url: `${portalOrigin}/statements`, expect: { textVisible: 'Month' } },
        step,
      ],
    }
  }

  async function importAndApprove(panel: Page, doc: WorkflowDocument): Promise<void> {
    await importViaBackground(panel, validateWorkflowAgainstSchema(doc))
    await approveViaBackground(panel, doc.id, doc.version)
    // save_page rides the downloads stack (design decision 11): the approval
    // record MUST include the optional permission, exactly like download steps.
    const store = await readStorage<WorkflowStoreMirror>(panel, 'workflows')
    const approvals = store?.[doc.id]?.approvals ?? {}
    const record = Object.values(approvals)[0]
    expect(record).toBeDefined()
    expect(
      (record as { requestedOptionalPermissions?: string[] } | undefined)?.requestedOptionalPermissions,
      'the approval record must include the downloads optional permission',
    ).toContain('downloads')
  }

  async function runToTerminal(extension: { context: BrowserContext }, panel: Page, docId: string, minimum = 1): Promise<RunHistoryRecord> {
    const reply = await panelRequest<{ ok?: boolean; error?: string }>(panel, { type: 'run-on-demand', workflowId: docId })
    expect(reply?.ok, reply?.error).toBe(true)
    const isTerminalRecord = (r: RunHistoryRecord): boolean => r.workflowId === docId && r.state.status !== 'queued' && r.state.status !== 'running'
    const history = await pollFor<RunHistoryRecord[]>(
      `a terminal history entry for ${docId}`,
      async () => (await readStorage<RunHistoryRecord[]>(panel, 'runHistory')) ?? [],
      (records) => records.filter(isTerminalRecord).length >= minimum,
    )
    const terminal = history.filter(isTerminalRecord)
    return terminal[terminal.length - 1] as RunHistoryRecord
  }

  test('html kind: the page snapshot lands under BrowserWorkflowAutomation/<name>.html and the log names the save', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      savePageWorkflowDoc({
        id: 'e2e_save_html',
        name: 'Save page: html snapshot',
        saveAs: 'statement-page.html',
        kind: 'html',
        expect: { textVisible: 'Month', mime: 'text/html', minBytes: 200 },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')
    // The step log names the save (log-safe: the declared name) and the mime check passed.
    const saveLog = record.state.log.find((entry) => entry.stepId === 'save_it')
    expect(saveLog?.status).toBe('passed')
    expect(saveLog?.warnings).toContain('page saved: statement-page.html')
    expect(saveLog?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'text/html' })

    // The snapshot is on disk under the constant subfolder — via downloads.search.
    // (Blob-URL downloads report no `mimeType` there; the mime verdict is the
    // extension's own check above, which ran against the adapter-reported type.)
    const items = await searchDownloads(extension.context)
    const saved = completedAt(items, 'BrowserWorkflowAutomation/statement-page.html')
    expect(saved, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toBeDefined()
    expect((saved?.totalBytes ?? 0)).toBeGreaterThanOrEqual(200)
  })

  test('text kind: the plain-text snapshot lands under BrowserWorkflowAutomation/<name>.txt', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      savePageWorkflowDoc({
        id: 'e2e_save_text',
        name: 'Save page: text snapshot',
        saveAs: 'statement-page.txt',
        kind: 'text',
        expect: { mime: 'text/plain', minBytes: 1 },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')
    const saveLog = record.state.log.find((entry) => entry.stepId === 'save_it')
    expect(saveLog?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'text/plain' })

    const items = await searchDownloads(extension.context)
    const saved = completedAt(items, 'BrowserWorkflowAutomation/statement-page.txt')
    expect(saved, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toBeDefined()
    expect((saved?.totalBytes ?? 0)).toBeGreaterThanOrEqual(1)
  })

  test('a lying mime expectation fails naming the check; the run reports no success', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      savePageWorkflowDoc({
        id: 'e2e_save_mime',
        name: 'Save page: mime mismatch',
        saveAs: 'statement-page.pdf',
        kind: 'html',
        expect: { textVisible: 'Month', mime: 'application/pdf' },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    // The adapter reports text/html for an html snapshot; the declared
    // application/pdf fails the mime check, naming it (task 7.6's rule).
    expect(record.state.status).toBe('failed-and-notified')
    expect(record.state.failure?.code).toBe('EXPECT_MISMATCH')
    expect(record.state.failure?.message).toContain('mime')
    const saveLog = record.state.log.find((entry) => entry.stepId === 'save_it')
    expect(saveLog?.status).toBe('failed')
    expect(saveLog?.checkResults).toContainEqual({ check: 'mime', passed: false, expected: 'application/pdf' })
    // The save itself happened before the check — the log still names it,
    // but the run never reports success.
    expect(saveLog?.warnings).toContain('page saved: statement-page.pdf')
  })

  test('an unreachable minBytes fails naming the check (the tiny-body case without a new fixture route)', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    // Cheapest honest tiny-body fixture: NO new portal route — the ordinary
    // statements page serializes to a few KB, so an absurdly high minBytes
    // exercises the same size-check failure path on a REAL snapshot.
    const doc = validateWorkflowAgainstSchema(
      savePageWorkflowDoc({
        id: 'e2e_save_minbytes',
        name: 'Save page: minBytes mismatch',
        saveAs: 'statement-page.html',
        kind: 'html',
        expect: { textVisible: 'Month', minBytes: 10_000_000 },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status).toBe('failed-and-notified')
    expect(record.state.failure?.code).toBe('EXPECT_MISMATCH')
    expect(record.state.failure?.message).toContain('minBytes')
    const saveLog = record.state.log.find((entry) => entry.stepId === 'save_it')
    expect(saveLog?.checkResults).toContainEqual({ check: 'minBytes', passed: false, expected: '10000000' })
  })

  test('a second run overwrites the declared saveAs: exactly ONE distinct final path, no " (1)" sibling', async ({
    runnerExtension: extension,
    portal,
  }) => {
    // Task 9.13/B4: save_page overwrite correctness — the saver's identity
    // (declared saveAs under the constant subfolder) must keep a re-run
    // OVERWRITING the same path (chrome conflictAction 'overwrite' family),
    // never uniquifying into `page (1).html`. Pattern:
    // extension-downloads.spec.ts "restarted run overwrites".
    portalOrigin = portalUrl(portal)
    await signInPortal(extension.context)
    await restoreRealDownloadBehavior(extension.context)
    const doc = validateWorkflowAgainstSchema(
      savePageWorkflowDoc({
        id: 'e2e_save_overwrite',
        name: 'Save page: overwrite on conflict',
        saveAs: 'statement-page.html',
        kind: 'html',
        expect: { textVisible: 'Month', minBytes: 200 },
      }),
    )

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await enableImportDevFlag(panel)
    await importAndApprove(panel, doc)

    // No idempotencyKey on the document: BOTH runs execute (no skip).
    const first = await runToTerminal(extension, panel, doc.id, 1)
    expect(first.state.status, JSON.stringify(first.state.failure)).toBe('succeeded')
    const second = await runToTerminal(extension, panel, doc.id, 2)
    expect(second.state.status, JSON.stringify(second.state.failure)).toBe('succeeded')
    expect(second.runId).not.toBe(first.runId)

    const items = await searchDownloads(extension.context)
    const atTarget = items.filter((item) => (item.filename ?? '').endsWith('BrowserWorkflowAutomation/statement-page.html'))
    // The search HISTORY may keep one entry per run, but both point at the
    // SAME overwritten path — one file on disk, no "(1)" uniquify suffix.
    const distinctPaths = new Set(atTarget.map((item) => item.filename))
    expect(distinctPaths.size, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toBe(1)
    expect(atTarget.length).toBeGreaterThanOrEqual(1)
    expect(atTarget.every((item) => item.state === 'complete')).toBe(true)
    // No uniquified siblings of the declared saveAs.
    const suffixes = items.filter((item) => /statement-page \(\d+\)\.html$/.test(item.filename ?? ''))
    expect(suffixes, JSON.stringify(items.map((item) => item.filename))).toHaveLength(0)
  })
})
