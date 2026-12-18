import { readFileSync } from 'node:fs'

import type { BrowserContext, Page } from 'playwright'

import type { WorkflowDocument } from '@bwa/workflow-schema'

import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { getBackground, launchWithExtension, portalUrl, resolveRunnerExtensionPath, restoreRealDownloadBehavior, type ExtensionSession } from '../support/harness.js'
import {
  E2E_DOMAIN,
  STORAGE_KEYS,
  approveViaBackground,
  importViaBackground,
  openSidePanel,
  panelRequest,
  pollFor,
  readStorage,
  validateWorkflowAgainstSchema,
  writeStorage,
  type RunHistoryRecord,
} from '../support/runner.js'

/**
 * Workflow memory, end to end in a real headless Chromium with the REAL
 * extension build (add-workflow-memory task 7.2): a remembered page number
 * and a `collect` step that grows ONE CSV in Downloads, against the fixture
 * shop's numbered pages (task 7.1: 4 products a page, pages 1–3 hold cards,
 * page 4 is empty).
 *
 * The file is read back from disk: `chrome.downloads.search` gives the
 * absolute path Chrome saved to, and the test reads it with fs. Real download
 * behaviour is restored first (Playwright otherwise renames every download to
 * a GUID), the same way the download specs do.
 */

interface MemoryMirror {
  [workflowId: string]: { values: Record<string, { value: string; type: string; setBy: string }>; collections: string[] }
}

test.describe('extension workflow memory', () => {
  test.setTimeout(180_000)

  /* ---------------------------------------------------------------- */
  /* The workflow document                                             */
  /* ---------------------------------------------------------------- */

  interface ShopDocOptions {
    version?: number
    /** The remembered input's starting value. */
    firstPage?: number
    /** A step after collect that cannot pass: the run fails AFTER reading rows. */
    failAfterCollect?: boolean
    /** Adds a daily 08:00 UTC trigger, so there is a schedule to pause. */
    scheduled?: boolean
  }

  function shopDoc(origin: string, opts: ShopDocOptions = {}): WorkflowDocument {
    return validateWorkflowAgainstSchema({
      id: 'e2e_memory_shop',
      schema: '1.0',
      version: opts.version ?? 1,
      name: 'Collect shop products',
      kind: 'fetch',
      ...(opts.scheduled === true ? { trigger: { type: 'schedule', cron: '0 8 * * *', timezone: 'UTC', earlyCheck: false } } : {}),
      permissions: { domains: [E2E_DOMAIN], writes: false },
      inputs: { page: { type: 'number', default: opts.firstPage ?? 1, remember: { add: 1 } } },
      steps: [
        { id: 'go', type: 'navigate', url: `${origin}/shop?page={{page}}`, expect: { textVisible: 'Products' } },
        {
          id: 'read',
          type: 'extract',
          set: 'products',
          target: { locators: ['role=listitem'], within: { role: 'list', containsText: 'Products' } },
          expect: { textVisible: 'Products' },
        },
        {
          id: 'save',
          type: 'collect',
          source: 'products',
          columns: [
            { name: 'Name', locators: ['role=heading'] },
            { name: 'Link', locators: ['role=link'], read: 'link' },
          ],
          key: ['Link'],
          mode: 'append',
          onEmpty: 'stop',
          saveAs: 'WebChores/products.csv',
        },
        ...(opts.failAfterCollect === true ? [{ id: 'never', type: 'assert' as const, expect: { textVisible: 'This text is never on the page' } }] : []),
      ],
    })
  }

  /* ---------------------------------------------------------------- */
  /* Driving runs and reading the results                              */
  /* ---------------------------------------------------------------- */

  async function terminalRecord(panel: Page, runId: string): Promise<RunHistoryRecord> {
    const record = await pollFor<RunHistoryRecord | undefined>(
      `run ${runId} reaching a terminal state`,
      async () =>
        ((await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []).find(
          (candidate) => candidate.runId === runId && candidate.state.status !== 'queued' && candidate.state.status !== 'running',
        ),
      (found) => found !== undefined,
      60_000,
    )
    return record as RunHistoryRecord
  }

  async function runOnce(panel: Page, workflowId: string): Promise<RunHistoryRecord> {
    const reply = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, { type: 'run-on-demand', workflowId })
    expect(reply.ok, reply.error).toBe(true)
    return terminalRecord(panel, reply.runId ?? '')
  }

  async function importAndApprove(panel: Page, doc: WorkflowDocument): Promise<void> {
    await importViaBackground(panel, doc)
    await approveViaBackground(panel, doc.id, doc.version)
  }

  async function memory(panel: Page): Promise<MemoryMirror> {
    return (await readStorage<MemoryMirror>(panel, 'workflowMemory')) ?? {}
  }

  /** The CSV Chrome saved, read from disk; null when no such download completed. */
  async function savedCsv(context: BrowserContext): Promise<string | null> {
    const worker = await getBackground(context)
    const path = await worker.evaluate(async () => {
      const items = await chrome.downloads.search({})
      const found = items.find((item) => item.state === 'complete' && (item.filename ?? '').endsWith('products.csv'))
      return found?.filename ?? null
    })
    return path === null ? null : readFileSync(path, 'utf8')
  }

  /** The product numbers in the CSV, in file order. */
  function productsIn(csv: string): number[] {
    return [...csv.matchAll(/Product #(\d+)/g)].map((match) => Number(match[1]))
  }

  /** Closes kept automation tabs on the portal so the next run loads its page fresh. */
  async function closeKeptRunTabs(extension: ExtensionSession, origin: string): Promise<void> {
    for (const page of extension.context.pages()) {
      if (page.url().startsWith(origin)) await page.close().catch(() => undefined)
    }
  }

  /* ---------------------------------------------------------------- */
  /* Scenarios                                                         */
  /* ---------------------------------------------------------------- */

  test('two runs give one file with both pages, each product once', async ({ runnerExtension: extension, portal }) => {
    const origin = portalUrl(portal)
    await restoreRealDownloadBehavior(extension.context)
    const doc = shopDoc(origin)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)

    const first = await runOnce(panel, doc.id)
    expect(first.state.status, JSON.stringify(first.state.failure)).toBe('succeeded')
    expect(first.state.resolvedInputs?.page).toBe('1')
    expect((await memory(panel))[doc.id]?.values.page?.value).toBe('2')
    expect(productsIn((await savedCsv(extension.context)) ?? '')).toEqual([1, 2, 3, 4])

    await closeKeptRunTabs(extension, origin)
    const second = await runOnce(panel, doc.id)
    expect(second.state.status, JSON.stringify(second.state.failure)).toBe('succeeded')
    expect(second.state.resolvedInputs?.page).toBe('2')
    expect((await memory(panel))[doc.id]?.values.page?.value).toBe('3')

    const csv = (await savedCsv(extension.context)) ?? ''
    expect(productsIn(csv)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(csv.match(/Name,Link/g)).toHaveLength(1) // one header, one file
    expect(csv).toContain('/shop/product/8')

    // The rows never reach run history or the outbox: counts only.
    const history = JSON.stringify(await readStorage(panel, STORAGE_KEYS.runHistory))
    const outbox = JSON.stringify(await readStorage(panel, STORAGE_KEYS.resultOutbox))
    expect(history).not.toContain('Product #5')
    expect(outbox).not.toContain('Product #5')
    expect(first.state.log.find((entry) => entry.stepId === 'save')?.warnings?.join(' ')).toContain('added 4 row(s)')
  })

  test('a failed run keeps the rows it read but does not move the page: the next run reads the same page', async ({ runnerExtension: extension, portal }) => {
    const origin = portalUrl(portal)
    await restoreRealDownloadBehavior(extension.context)
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, shopDoc(origin))
    expect((await runOnce(panel, 'e2e_memory_shop')).state.status).toBe('succeeded') // page 1 → memory 2
    await closeKeptRunTabs(extension, origin)

    // Version 2 fails AFTER it has read page 2's rows.
    await importAndApprove(panel, shopDoc(origin, { version: 2, failAfterCollect: true }))
    const failed = await runOnce(panel, 'e2e_memory_shop')
    expect(failed.state.status).toBe('failed-and-notified')
    expect(failed.state.resolvedInputs?.page).toBe('2')
    expect((await memory(panel))['e2e_memory_shop']?.values.page?.value).toBe('2') // not moved
    // The rows the failed run read are kept in the file (live rows); only the page number stays.
    expect(productsIn((await savedCsv(extension.context)) ?? '')).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    await closeKeptRunTabs(extension, origin)

    // The failed run was saved as a test case that gates the next approval:
    // retire it on purpose, as a person would after fixing the workflow.
    const retired = await panelRequest<{ ok: boolean }>(panel, {
      type: 'retire-test-case',
      workflowId: 'e2e_memory_shop',
      caseId: `${failed.runId}:failed-run`,
      reason: 'the failing check was a test of the failure path',
    })
    expect(retired.ok).toBe(true)

    // Version 3 works: it continues from page 2 and the file has every product once.
    await importAndApprove(panel, shopDoc(origin, { version: 3 }))
    const repeated = await runOnce(panel, 'e2e_memory_shop')
    expect(repeated.state.status, JSON.stringify(repeated.state.failure)).toBe('succeeded')
    expect(repeated.state.resolvedInputs?.page).toBe('2')
    expect(productsIn((await savedCsv(extension.context)) ?? '')).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
  })

  test('a Chrome restart doubles nothing: memory survives, and a page read again adds no row twice', async ({ portal }) => {
    const origin = portalUrl(portal)
    const doc = shopDoc(origin)
    // The SAME profile twice: chrome.storage (the memory) lives in it.
    const userDataDir = test.info().outputPath('profile')
    const extensionPath = resolveRunnerExtensionPath()

    const first = await launchWithExtension(extensionPath, { userDataDir })
    try {
      await seedOnboardingSeen(first)
      await restoreRealDownloadBehavior(first.context)
      const panel = await openSidePanel(first.context, first.extensionId)
      await importAndApprove(panel, doc)
      const run = await runOnce(panel, doc.id)
      expect(run.state.status, JSON.stringify(run.state.failure)).toBe('succeeded')
      expect(productsIn((await savedCsv(first.context)) ?? '')).toEqual([1, 2, 3, 4])
    } finally {
      await first.context.close()
    }

    const second = await launchWithExtension(extensionPath, { userDataDir })
    try {
      const panel = await openSidePanel(second.context, second.extensionId)
      // The restart kept what the first launch remembered.
      const kept = (await memory(panel))[doc.id]
      expect(kept?.values.page?.value).toBe('2')
      expect(kept?.collections).toEqual(['save'])

      // The user puts the value back to 1, so page 1 is read again: the key
      // stops every row being added a second time.
      await writeStorage(panel, 'workflowMemory', {
        [doc.id]: { values: { page: { value: '1', type: 'number', setBy: 'user', at: new Date().toISOString() } }, collections: ['save'] },
      })
      const again = await runOnce(panel, doc.id)
      expect(again.state.status, JSON.stringify(again.state.failure)).toBe('succeeded')
      expect(again.state.log.find((entry) => entry.stepId === 'save')?.warnings?.join(' ')).toContain('added 0 row(s)')
      expect((await memory(panel))[doc.id]?.values.page?.value).toBe('2')
      // The first launch's downloads list is gone with its browser; the file on disk is what the run rewrote.
      expect(productsIn((await savedCsv(second.context)) ?? '')).toEqual([1, 2, 3, 4])
    } finally {
      await second.context.close()
    }
  })

  test('the last page ends the job: the run fails as no more rows and the schedule pauses', async ({ runnerExtension: extension, portal }) => {
    const origin = portalUrl(portal)
    await restoreRealDownloadBehavior(extension.context)
    const doc = shopDoc(origin, { firstPage: 3, scheduled: true })
    const panel = await openSidePanel(extension.context, extension.extensionId)
    await importAndApprove(panel, doc)
    // The scheduling handlers are exercised elsewhere; the pause needs a schedule entry to flip.
    const scheduled = await panelRequest<{ ok: boolean; error?: string }>(panel, { type: 'schedule-version', workflowId: doc.id, version: doc.version })
    expect(scheduled.ok, scheduled.error).toBe(true)

    const last = await runOnce(panel, doc.id) // page 3: the last one with products
    expect(last.state.status, JSON.stringify(last.state.failure)).toBe('succeeded')
    await closeKeptRunTabs(extension, origin)

    const past = await runOnce(panel, doc.id) // page 4: no cards
    expect(past.state.status).toBe('failed-and-notified')
    expect(past.state.failure?.code).toBe('NO_MORE_ROWS')
    expect(past.state.resolvedInputs?.page).toBe('4')
    await pollFor<Record<string, { paused?: boolean }>>(
      'the schedule store flagging the workflow paused',
      async () => (await readStorage<Record<string, { paused?: boolean }>>(panel, 'schedules')) ?? {},
      (schedules) => schedules[doc.id]?.paused === true,
      15_000,
    )
    // Nothing moved or was written by the failed run.
    expect((await memory(panel))[doc.id]?.values.page?.value).toBe('4')
    expect(productsIn((await savedCsv(extension.context)) ?? '')).toEqual([9, 10, 11, 12])
  })
})
