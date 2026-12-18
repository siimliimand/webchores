import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { BrowserContext, Page } from 'playwright'

import type { WorkflowDocument } from '@bwa/workflow-schema'

import { expect, seedOnboardingSeen, test } from '../support/fixtures.js'
import { E2E_PORTAL_HOSTNAME, getBackground, restoreRealDownloadBehavior } from '../support/harness.js'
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
  type RunHistoryRecord,
} from '../support/runner.js'

/**
 * Repeats inside repeats, in a real Chromium with the real extension
 * (add-nested-repeats-pauses-and-live-rows 9.2): a list of ads on two result
 * pages, each ad with a list of files on two result pages. The "next" link of
 * the ad pager changes the address only after a delay (task 2.2: the run must
 * wait for the new address). The result is a CSV with one row per file.
 */

const ADS = [['Oak table', 'Pine chair'], ['Birch shelf']]
const FILES = [['plan', 'photo'], ['manual']]

function startSite(): Promise<{ origin: string; close(): void }> {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://x')
    const html = (body: string): void => {
      response.setHeader('content-type', 'text/html')
      response.end(`<!doctype html><title>Ads</title><main>${body}</main>`)
    }
    const page = Number(url.searchParams.get('page') ?? '1')
    if (url.pathname === '/ads') {
      const items = ADS[page - 1] ?? []
      const next = page < ADS.length ? `<a id="next" href="#" onclick="setTimeout(()=>{location.href='/ads?page=${page + 1}'},700);return false">Next ads</a>` : ''
      html(`<h1>Ads</h1><ul class="ads">${items.map((name, i) => `<li><a href="/ad/${page}-${i}">${name}</a></li>`).join('')}</ul>${next}`)
    } else if (url.pathname.startsWith('/ad/')) {
      const [adPage, adIndex] = url.pathname.slice(4).split('-').map(Number)
      const name = ADS[(adPage ?? 1) - 1]?.[adIndex ?? 0] ?? '?'
      // Every ad has two result pages of files: 2 files, then 1.
      const items = FILES[page - 1] ?? []
      const next = page < FILES.length ? `<a id="next-files" href="${url.pathname}?page=${page + 1}">Next files</a>` : ''
      html(`<h1>${name}</h1><ul class="files">${items.map((file, i) => `<li><a href="/file/${page}-${i}?ad=${encodeURIComponent(name)}">${file}</a></li>`).join('')}</ul>${next}`)
    } else if (url.pathname.startsWith('/file/')) {
      html(`<h2>File ${url.pathname.slice(6)}</h2>`)
    } else {
      response.statusCode = 404
      response.end()
    }
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ origin: `http://${E2E_PORTAL_HOSTNAME}:${(server.address() as AddressInfo).port}`, close: () => server.close() }))
  })
}

function nestedDoc(origin: string, pause?: WorkflowDocument['steps'][number]): WorkflowDocument {
  void pause
  return validateWorkflowAgainstSchema({
    id: 'e2e_nested_ads',
    schema: '1.0',
    version: 1,
    name: 'Ads with files',
    kind: 'fetch',
    permissions: { domains: [E2E_DOMAIN], writes: false },
    inputs: {},
    steps: [
      { id: 'go', type: 'navigate', url: `${origin}/ads`, expect: { elementPresent: 'css=ul.ads a' } },
      {
        id: 'ads',
        type: 'loop',
        each: ['css=ul.ads a'],
        maxIterations: 20,
        pages: { by: 'link', target: ['css=a#next'], max: 5 },
        pause: { items: { unit: 'seconds', min: 0 }, pages: { unit: 'seconds', min: 0 } },
        steps: ['open_ad', 'ad_title', 'files', 'open_file', 'file_name', 'row', 'back_file', 'back_ad'],
      },
      { id: 'open_ad', type: 'click', effect: 'read', target: { locators: ['nth={{ads_item}}|css=ul.ads a'] }, expect: { elementPresent: 'css=h1' } },
      { id: 'ad_title', type: 'extract', set: 'ad', target: { locators: ['css=h1'] }, expect: {} },
      {
        id: 'files',
        type: 'loop',
        each: ['css=ul.files a'],
        maxIterations: 20,
        pages: { by: 'link', target: ['css=a#next-files'], max: 5 },
        pause: { items: { unit: 'seconds', min: 0 }, pages: { unit: 'seconds', min: 0 } },
        steps: ['open_file', 'file_name', 'row', 'back_file'],
      },
      { id: 'open_file', type: 'click', effect: 'read', target: { locators: ['nth={{files_item}}|css=ul.files a'] }, expect: { elementPresent: 'css=h2' } },
      { id: 'file_name', type: 'extract', set: 'file', target: { locators: ['css=h2'] }, expect: {} },
      { id: 'row', type: 'collect', values: { ad: '{{ad}}', file: '{{file}}' }, mode: 'append', saveAs: 'WebChores/ad-files.csv' },
      { id: 'back_file', type: 'navigate', url: '{{files_page_url}}', expect: { elementPresent: 'css=ul.files a' } },
      { id: 'back_ad', type: 'navigate', url: '{{ads_page_url}}', expect: { elementPresent: 'css=ul.ads a' } },
    ],
  })
}

test.describe('extension nested repeats', () => {
  test.setTimeout(300_000)

  async function terminal(panel: Page, runId: string): Promise<RunHistoryRecord> {
    return (await pollFor<RunHistoryRecord | undefined>(
      `run ${runId} reaching a terminal state`,
      async () =>
        ((await readStorage<RunHistoryRecord[]>(panel, STORAGE_KEYS.runHistory)) ?? []).find(
          (candidate) => candidate.runId === runId && candidate.state.status !== 'queued' && candidate.state.status !== 'running',
        ),
      (found) => found !== undefined,
      240_000,
    )) as RunHistoryRecord
  }

  async function savedCsv(context: BrowserContext): Promise<string | null> {
    const worker = await getBackground(context)
    const path = await worker.evaluate(async () => {
      const items = await chrome.downloads.search({})
      return items.find((item) => item.state === 'complete' && (item.filename ?? '').endsWith('ad-files.csv'))?.filename ?? null
    })
    return path === null ? null : readFileSync(path, 'utf8')
  }

  test('every file of every ad on every result page is read once, and the pager that changes the address late is waited for', async ({ runnerExtension: extension }) => {
    await seedOnboardingSeen(extension)
    await restoreRealDownloadBehavior(extension.context)
    const site = await startSite()
    try {
      const doc = nestedDoc(site.origin)
      const panel = await openSidePanel(extension.context, extension.extensionId)
      await importViaBackground(panel, doc)
      await approveViaBackground(panel, doc.id, doc.version)
      const reply = await panelRequest<{ ok: boolean; runId?: string; error?: string }>(panel, { type: 'run-on-demand', workflowId: doc.id })
      expect(reply.ok, reply.error).toBe(true)
      const run = await terminal(panel, reply.runId ?? '')
      expect(run.state.status, JSON.stringify(run.state.failure)).toBe('succeeded')
      const csv = (await savedCsv(extension.context)) ?? ''
      const rows = csv.trim().split(/\r?\n/).slice(1)
      // Ad page 1: two ads, each with 2 + 1 files; ad page 2: one ad with 2 + 1 files.
      expect(rows).toHaveLength(9)
      for (const ad of ['Oak table', 'Pine chair', 'Birch shelf']) expect(rows.filter((row) => row.startsWith(ad))).toHaveLength(3)
    } finally {
      site.close()
    }
  })
})
