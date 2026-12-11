import { readFile } from 'node:fs/promises'

import { expect, test } from '../support/fixtures.js'
import { getBackground, portalUrl, restoreRealDownloadBehavior } from '../support/harness.js'
import {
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

  /**
   * Minimal page-side DOM shapes for the innerText probe in the
   * visible-text test below: that callback runs IN THE PAGE, where
   * `document` and the element APIs exist, but the e2e package has no DOM
   * lib — the same narrow-cast pattern as the
   * `(globalThis as unknown as { ... })` probes in the watch and connector
   * specs.
   */
  interface ProbeElement {
    innerText: string
    /** The open shadow root, when the element is a host and one is attached. */
    shadowRoot: ProbeElement | null
    /** The shadow root's element children (light-DOM children are unused). */
    children: ProbeElement[]
    /** The frame's content document (same-origin only — it must be ready). */
    contentDocument: ProbePage | null
  }

  interface ProbePage {
    title: string
    /** The document's body element (the frame probe reads its innerText). */
    body: ProbeElement | null
    getElementById(id: string): ProbeElement | null
    querySelector(selectors: string): ProbeElement | null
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
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')
    // The step log names the save (log-safe: the declared name) and the mime check passed.
    // fix-save-page-visible-text (design decision 4): the note now also names
    // the capture's exclusions — the statements page carries one script.
    const saveLog = record.state.log.find((entry) => entry.stepId === 'save_it')
    expect(saveLog?.status).toBe('passed')
    expect(saveLog?.warnings).toContain('page saved: statement-page.html — 1 script/style element removed')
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
    // but the run never reports success. fix-save-page-visible-text (design
    // decision 4): the note names the capture's one exclusion too.
    expect(saveLog?.warnings).toContain('page saved: statement-page.pdf — 1 script/style element removed')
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

  /**
   * fix-save-page-visible-text task 1.4: the text kind's e2e pin on the
   * real Chrome save path, on the fixture page (task 1.1). Three legs:
   *
   * - AGREEMENT (design decision 1 — "Chrome uses innerText; tests use a
   *   walker with the same rules"): the expected lines are built IN THE
   *   BROWSER from per-root innerText of the very page the run then saves —
   *   title, light-DOM blocks (the <br> splits p2 in two), the open shadow
   *   root's children, the same-origin frame's body — and the saved file's
   *   non-empty trimmed lines must EQUAL that array. Blank-line rhythm
   *   legitimately differs between innerText (one \n per rendered line) and
   *   the walker (\n\n between blocks); content lines may not.
   * - LEAK: the fixture embeds a >= 200 KB state script plus a display:none
   *   div, a [hidden] p, a visibility:hidden p, a noscript and a template;
   *   none of their text may reach the file. The CONTENT-INDEPENDENT
   *   maxBytes cap (4000) is the alarm: under the OLD textContent semantics
   *   the copy blew far past it, under the walker it is a few hundred bytes.
   * - STATS in the step log (design decision 4): the save note names the
   *   exclusions exactly — 4 = 2 scripts + noscript + template, 3 = the
   *   three kinds of hidden element, 1 = the cross-origin frame.
   *
   * /save needs no portal session (fixtures/src/server.ts), so no
   * signInPortal — but the save still rides chrome.downloads, so
   * restoreRealDownloadBehavior stays, and the file is read through the
   * ABSOLUTE path Chrome itself reports (never a guessed directory).
   */
  test('text kind on the visible-text fixture: only what the page shows lands in the file, and innerText agrees with the saved lines', async ({
    runnerExtension: extension,
    portal,
  }) => {
    portalOrigin = portalUrl(portal)
    await restoreRealDownloadBehavior(extension.context)

    // ---- Leg 1: the expected lines, straight from the browser's innerText.
    const reader = await extension.context.newPage()
    await reader.goto(`${portalOrigin}/save`)
    // READY = the page's own script effects are live: the shadow root is
    // attached AND the same-origin frame's document is parsed — innerText
    // over an unattached root or an about:blank frame would under-read.
    await reader.waitForFunction(() => {
      const win = globalThis as unknown as { document: ProbePage }
      const host = win.document.getElementById('host')
      if (host === null || host.shadowRoot === null) return false
      const frameBody = win.document.getElementById('frame-same')?.contentDocument?.body ?? null
      if (frameBody === null) return false
      return frameBody.innerText.includes('Frame paragraph')
    })
    const expectedLines: string[] = await reader.evaluate(() => {
      const win = globalThis as unknown as { document: ProbePage }
      const lines: string[] = []
      const push = (text: string): void => {
        for (const line of text.split('\n')) {
          const trimmed = line.trim()
          if (trimmed !== '') lines.push(trimmed)
        }
      }
      const pushEl = (el: ProbeElement | null): void => {
        if (el !== null) push(el.innerText)
      }
      push(win.document.title)
      pushEl(win.document.querySelector('h1'))
      pushEl(win.document.querySelector('#p1'))
      // innerText keeps the <br> as '\n' — p2 arrives as two lines.
      pushEl(win.document.querySelector('#p2'))
      pushEl(win.document.querySelector('#tail'))
      const shadowRoot = win.document.getElementById('host')?.shadowRoot ?? null
      if (shadowRoot !== null) {
        for (const child of Array.from(shadowRoot.children)) pushEl(child)
      }
      const frameBody = win.document.getElementById('frame-same')?.contentDocument?.body ?? null
      pushEl(frameBody)
      return lines
    })
    await reader.close()
    // A fixture drift must fail HERE with a clear message — not as a
    // confusing content mismatch against the saved file at the bottom.
    expect(expectedLines).toEqual([
      'Visible text fixture',
      'Quarterly report',
      'Amount 100 euro',
      'Line one',
      'line two',
      'inline tail',
      'Price: 42 kr',
      'Frame paragraph one',
      'Frame paragraph two',
    ])

    // ---- Leg 2: the workflow run (the maxBytes cap is the leak alarm).
    const doc = validateWorkflowAgainstSchema({
      id: 'e2e_save_visible_text',
      schema: '1.0',
      version: 1,
      name: 'Save page: visible text fixture',
      kind: 'fetch',
      permissions: { domains: [SITE_KEY], writes: false },
      inputs: {},
      steps: [
        { id: 'n1', type: 'navigate', url: `${portalOrigin}/save`, expect: { textVisible: 'Quarterly report' } },
        {
          id: 'save_it',
          type: 'save_page',
          saveAs: 'visible-page.txt',
          kind: 'text',
          expect: { mime: 'text/plain', minBytes: 50, maxBytes: 4000 },
        },
      ],
    })

    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)
    const record = await runToTerminal(extension, panel, doc.id)

    expect(record.state.status, JSON.stringify(record.state.failure)).toBe('succeeded')
    const saveLog = record.state.log.find((entry) => entry.stepId === 'save_it')
    expect(saveLog?.status).toBe('passed')
    expect(saveLog?.warnings).toContain(
      'page saved: visible-page.txt — 4 script/style elements removed, 3 hidden elements skipped, 1 frame skipped',
    )
    expect(saveLog?.checkResults).toContainEqual({ check: 'mime', passed: true, expected: 'text/plain' })

    // ---- Leg 3: the file itself, via the path Chrome itself reports.
    const items = await searchDownloads(extension.context)
    const saved = completedAt(items, 'BrowserWorkflowAutomation/visible-page.txt')
    expect(saved, JSON.stringify(items.map((item) => ({ f: item.filename, s: item.state })))).toBeDefined()
    expect(saved?.state).toBe('complete')
    const filename = saved?.filename
    if (filename === undefined) throw new Error('no filename on the visible-page.txt download item')
    const text = await readFile(filename, 'utf8')
    // The file holds exactly the capture Chrome reported (plain ASCII, so
    // characters and bytes coincide).
    expect(text.length).toBe(saved?.totalBytes)
    // THE agreement assertion: the file's non-empty trimmed lines equal the
    // browser's own innerText lines from leg 1 — insensitive to the
    // blank-line rhythm that legitimately differs between innerText and the
    // walker.
    const savedLines = text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '')
    expect(savedLines).toEqual(expectedLines)
    // None of the fixture's unrendered text may land: the state script's
    // payload, the display:none div, the [hidden] p, the visibility:hidden
    // p, the noscript fallback and the template content.
    expect(text).not.toContain('STATE-SECRET-MARKER')
    expect(text).not.toContain('INITIAL_STATE')
    expect(text).not.toContain('internal id 42')
    expect(text).not.toContain('hidden paragraph secret')
    expect(text).not.toContain('visibility secret')
    expect(text).not.toContain('noscript fallback text')
    expect(text).not.toContain('template payload text')
  })
})
