/**
 * DownloadHooks tests (tasks 7.1–7.5): arm-time method selection (plain-link
 * classification content-side, the per-site table as a hint, the single
 * claim), the whichever-fires-first race with loser cleanup, delivery to
 * disk through the saver BEFORE the outcome resolves, name derivation with
 * the constant subfolder, watch rename + interrupted/cancelled paths, and
 * the deadline.
 */

import { beforeEach, describe, expect, test } from 'vitest'
import type { DownloadMethod } from '@bwa/interpreter'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { loadDownloadMethods, recordDownloadMethod, loadStoredAttachments, type DownloadMethodTable } from '../lib/stores'
import { createChromeDownloadHooks, DOWNLOAD_SUBFOLDER, DownloadClaimError, type CreatedDownload, type DownloadHooksDeps, type DownloadsApiSlice } from './downloadsHooks'
import type { DownloadCommand, DownloadReply } from '../content/inpageCore'
import type { PermissionsDep } from '../host/types'

/* ------------------------------------------------------------------ */
/* Fakes                                                               */
/* ------------------------------------------------------------------ */

interface DeltaListener {
  (delta: { id: number; state?: { current?: string }; filename?: { current?: string } }): void
}

class FakeDownloads implements DownloadsApiSlice {
  nextId = 1
  readonly changedListeners: DeltaListener[] = []
  readonly createdListeners: Array<(item: { id: number; url?: string; filename?: string; mime?: string; totalBytes?: number }) => void> = []
  readonly determiningListeners: Array<(item: CreatedDownload, suggest: (s: { filename: string; conflictAction?: string }) => void) => void> = []
  readonly downloaded: Array<{ url: string; filename?: string }> = []
  readonly cancelled: number[] = []
  readonly removedFiles: number[] = []
  readonly erased: number[] = []
  readonly suggestions: Array<{ id: number; filename: string } | null> = []
  readonly items: Array<{ id: number; url?: string; filename?: string; mime?: string; state?: string; totalBytes?: number; error?: string }> = []

  async download(options: { url: string; filename?: string }): Promise<number> {
    this.downloaded.push({ ...options })
    const id = this.nextId++
    this.items.push({ id, state: 'in_progress', filename: options.filename })
    // Complete on a MACROTASK boundary: the saver adds its onChanged
    // listener right after this promise resolves, so a microtask would fire
    // before the listener exists (real Chrome behaves like the macrotask).
    setTimeout(() => {
      for (const listener of [...this.changedListeners]) {
        listener({ id, state: { current: 'complete' }, filename: { current: `/downloads/${options.filename}` } })
      }
    }, 0)
    return id
  }

  async search(query: { id?: number }): Promise<Array<{ id: number; url?: string; filename?: string; mime?: string; state?: string; totalBytes?: number; error?: string }>> {
    return this.items.filter((item) => query.id === undefined || item.id === query.id)
  }

  async cancel(query: { id?: number }): Promise<void> {
    if (query.id !== undefined) this.cancelled.push(query.id)
  }

  async removeFile(downloadId: number): Promise<void> {
    this.removedFiles.push(downloadId)
  }

  async erase(query: { id?: number }): Promise<number> {
    if (query.id !== undefined) this.erased.push(query.id)
    return 1
  }

  onChanged = {
    addListener: (listener: DeltaListener) => this.changedListeners.push(listener),
    removeListener: (listener: DeltaListener) => {
      const index = this.changedListeners.indexOf(listener)
      if (index >= 0) this.changedListeners.splice(index, 1)
    },
  }

  onCreated = {
    addListener: (listener: (item: { id: number; url?: string; filename?: string; mime?: string; totalBytes?: number }) => void) => this.createdListeners.push(listener),
    removeListener: (listener: (item: { id: number; url?: string; filename?: string; mime?: string; totalBytes?: number }) => void) => {
      const index = this.createdListeners.indexOf(listener)
      if (index >= 0) this.createdListeners.splice(index, 1)
    },
  }

  onDeterminingFilename = {
    addListener: (listener: (item: CreatedDownload, suggest: (s: { filename: string; conflictAction?: string }) => void) => void) =>
      this.determiningListeners.push(listener),
    removeListener: (listener: unknown) => {
      const index = this.determiningListeners.indexOf(listener as (typeof this.determiningListeners)[number])
      if (index >= 0) this.determiningListeners.splice(index, 1)
    },
  }

  /** Fires the determining handler; records one entry per listener: the suggestion, or null when none was made. */
  determine(id: number, url: string, filename: string, more: { referrer?: string; byExtensionId?: string } = {}): Array<{ id: number; filename: string } | null> {
    const recorded: Array<{ id: number; filename: string } | null> = []
    for (const listener of [...this.determiningListeners]) {
      let made: { id: number; filename: string } | null = null
      listener({ id, url, filename, ...more }, (suggestion) => {
        made = { id, filename: suggestion.filename }
        this.suggestions.push(made)
      })
      recorded.push(made)
    }
    return recorded
  }
}

function makeDeps(targetReply: Partial<Extract<DownloadReply, { type: 'download-target-result' }>> = {}) {
  const downloads = new FakeDownloads()
  const contentListeners: Array<(message: unknown) => void> = []
  const commands: DownloadCommand[] = []
  const savedNames: string[] = []
  const now = { value: new Date('2026-03-01T06:00:00.000Z') }

  const permissions: PermissionsDep = {
    contains: async () => true,
  }

  const deps: DownloadHooksDeps = {
    downloads,
    permissions,
    ensureOffscreenDocument: async () => {},
    sendMessage: async (message) => {
      const type = (message as { type?: string }).type
      if (type === 'create-blob-url') {
        return { type: 'create-blob-url-result', id: (message as { id: string }).id, ok: true, url: `blob:offscreen/${(message as { id: string }).id}` }
      }
      return { type: 'revoke-blob-url-result', ok: true }
    },
    contentCommand: async (command) => {
      commands.push(command)
      if (command.type === 'resolve-download-target') {
        return {
          type: 'download-target-result',
          matched: targetReply.matched ?? true,
          isPlainLink: targetReply.isPlainLink ?? false,
          ...(targetReply.href !== undefined ? { href: targetReply.href } : {}),
          ...(targetReply.suggestedName !== undefined ? { suggestedName: targetReply.suggestedName } : {}),
          ...(targetReply.detail !== undefined ? { detail: targetReply.detail } : {}),
          frameUrl: 'https://portal.supplier.example/statements',
        }
      }
      if (command.type === 'fetch-download-url') {
        const bytes = '%PDF-fixture'
        return { type: 'download-fetch-result', ok: true, bytesBase64: btoa(bytes), mime: 'application/pdf', byteLength: bytes.length }
      }
      return { type: 'download-blob-catch-result', ok: true }
    },
    onContentMessage: (listener) => {
      contentListeners.push(listener)
      return () => {
        const index = contentListeners.indexOf(listener)
        if (index >= 0) contentListeners.splice(index, 1)
      }
    },
    now: () => new Date(now.value.getTime()),
    saveTimeoutMs: 5_000,
  }

  const hooks = createChromeDownloadHooks(deps)
  return {
    hooks,
    downloads,
    commands,
    contentListeners,
    savedNames,
    now,
    emitBlobCapture: (armId: string) => {
      const report = { type: 'download-blob-captured', armId, bytesBase64: btoa('csv,data'), mime: 'text/csv', byteLength: 8 }
      for (const listener of [...contentListeners]) listener(report)
    },
    deps,
  }
}

const FAR_FUTURE = new Date('2026-03-01T06:01:00.000Z')
const PLAIN_LINK_REPLY = { matched: true, isPlainLink: true, href: 'https://portal.supplier.example/files/statement-2026-01.pdf', suggestedName: 'statement-2026-01.pdf' }
const BUTTON_REPLY = { matched: true, isPlainLink: false }

async function armFor(hooks: ReturnType<typeof createChromeDownloadHooks>, opts: { saveName?: string; siteKey?: string; targetSignature?: string } = {}) {
  return hooks.armDownload(['fetch', 'blob-catch', 'watch'], {
    saveName: opts.saveName ?? 'statement.pdf',
    siteKey: opts.siteKey ?? 'portal.supplier.example',
    targetSignature: opts.targetSignature ?? 'role=link[name="Download"]',
    targetLocators: ['role=link[name="Download"]'],
  })
}

/* ------------------------------------------------------------------ */
/* Arm-time method selection                                           */
/* ------------------------------------------------------------------ */

describe('armDownload method selection (task 7.4)', () => {
  let driver: MemoryDriver
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('a plain link narrows to fetch only, no claim, requiresClick false', async () => {
    const { hooks, commands, downloads } = makeDeps(PLAIN_LINK_REPLY)
    const token = await armFor(hooks)
    expect(token.requiresClick).toBe(false)
    expect(commands.filter((command) => command.type === 'arm-blob-catch')).toEqual([])
    expect(downloads.determiningListeners).toHaveLength(0) // no watch method armed
    expect(hooks.holdsClaim()).toBe(false)
  })

  test('a non-link target arms blob-catch + watch together and claims the filename handler', async () => {
    const { hooks, commands, downloads } = makeDeps(BUTTON_REPLY)
    const token = await armFor(hooks)
    expect(token.requiresClick).toBe(true)
    expect(commands.some((command) => command.type === 'arm-blob-catch')).toBe(true)
    expect(downloads.determiningListeners).toHaveLength(1)
    expect(hooks.holdsClaim()).toBe(true)
  })

  test('a recorded table method narrows the armed set (watch only: no blob command)', async () => {
    const { hooks, commands } = makeDeps(BUTTON_REPLY)
    await recordDownloadMethod('portal.supplier.example', 'role=link[name="Download"]', 'watch')
    const token = await armFor(hooks)
    expect(token.requiresClick).toBe(true)
    expect(commands.some((command) => command.type === 'arm-blob-catch')).toBe(false) // narrowed to watch only
    expect(hooks.holdsClaim()).toBe(true)
  })

  test('the table never gates: a recorded fetch for a non-link target is ignored', async () => {
    const { hooks, commands } = makeDeps(BUTTON_REPLY)
    await recordDownloadMethod('portal.supplier.example', 'role=link[name="Download"]', 'fetch')
    const token = await armFor(hooks)
    // fetch is not natural for a button; the full non-link set stays armed.
    expect(commands.some((command) => command.type === 'arm-blob-catch')).toBe(true)
    expect(token.requiresClick).toBe(true)
  })

  test('an arm whose click never happened is let go: the next one can be armed, and no listener stays', async () => {
    const { hooks, commands, downloads } = makeDeps(BUTTON_REPLY)
    const token = await armFor(hooks)
    await hooks.cancelDownload?.(token)
    expect(hooks.holdsClaim()).toBe(false)
    expect(downloads.determiningListeners).toHaveLength(0)
    expect(commands.some((command) => command.type === 'disarm-blob-catch')).toBe(true)
    await expect(armFor(hooks)).resolves.toMatchObject({ requiresClick: true })
  })

  test('a second arm while the claim is held fails with DownloadClaimError', async () => {
    const { hooks } = makeDeps(BUTTON_REPLY)
    await armFor(hooks)
    await expect(armFor(hooks)).rejects.toBeInstanceOf(DownloadClaimError)
  })
})

/* ------------------------------------------------------------------ */
/* Fetch method (task 7.1)                                             */
/* ------------------------------------------------------------------ */

describe('awaitDownload: fetch', () => {
  let driver: MemoryDriver
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('bytes are saved through the saver before the outcome resolves; metadata carries the saved path', async () => {
    const { hooks, downloads, commands } = makeDeps(PLAIN_LINK_REPLY)
    const token = await armFor(hooks)
    const outcome = await hooks.awaitDownload(token, FAR_FUTURE)

    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.method).toBe('fetch')
    expect(outcome.metadata?.filename).toBe('/downloads/BrowserWorkflowAutomation/statement.pdf')
    expect(outcome.metadata?.mimeType).toBe('application/pdf')
    expect(outcome.bytes?.length).toBe(12) // "%PDF-fixture"
    // The saver ran through downloads.download with the subfolder name + overwrite.
    expect(downloads.downloaded).toHaveLength(1)
    expect(downloads.downloaded[0]?.filename).toBe(`${DOWNLOAD_SUBFOLDER}/statement.pdf`)
    expect(downloads.downloaded[0]?.url).toContain('blob:offscreen')
    // The method that worked is recorded in the per-site table (task 7.4).
    const table = await loadDownloadMethods()
    expect(table['portal.supplier.example|role=link[name="Download"]']?.method).toBe('fetch')
    // The disarm command was sent after the outcome.
    expect(commands.some((command) => command.type === 'disarm-blob-catch')).toBe(true)
  })

  test('a failed page fetch reports interrupted with the reason', async () => {
    const made = makeDeps(PLAIN_LINK_REPLY)
    const hooks = createChromeDownloadHooks({
      ...made.deps,
      contentCommand: async (command) =>
        command.type === 'fetch-download-url'
          ? { type: 'download-fetch-result', ok: false, error: 'the server answered 503 Service Unavailable', status: 503 }
          : made.deps.contentCommand(command),
    })
    const token = await hooks.armDownload(['fetch', 'blob-catch', 'watch'], {
      saveName: 'statement.pdf',
      siteKey: '',
      targetSignature: '',
      targetLocators: ['role=link[name="Download"]'],
    })
    const outcome = await hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.reason).toBe('interrupted')
    expect(outcome.message).toContain('503')
  })

  test('a deadline passes with nothing firing', async () => {
    const { hooks } = makeDeps(BUTTON_REPLY)
    const token = await armFor(hooks)
    const outcome = await hooks.awaitDownload(token, new Date('2026-03-01T05:59:00.000Z')) // deadline in the past
    expect(outcome).toEqual({ ok: false, reason: 'deadline' })
  })
})

/* ------------------------------------------------------------------ */
/* Blob-catch + watch race                                             */
/* ------------------------------------------------------------------ */

describe('awaitDownload: blob-catch wins the race (task 7.2)', () => {
  let driver: MemoryDriver
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('the blob capture delivers the bytes and cancels the watched Chrome download', async () => {
    const { hooks, downloads, emitBlobCapture } = makeDeps(BUTTON_REPLY)
    const token = await armFor(hooks)
    const pending = hooks.awaitDownload(token, FAR_FUTURE)

    // Chrome starts the page's own download (the click's effect)…
    downloads.createdListeners.forEach((listener) => listener({ id: 101, url: 'blob:https://portal.supplier.example/uuid', mime: 'text/csv', totalBytes: 8 }))
    downloads.determine(101, 'blob:https://portal.supplier.example/uuid', 'export.csv')
    // …then the MAIN-world capture arrives through the isolated forwarder.
    emitBlobCapture(token.id)

    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.method).toBe('blob-catch')
    expect(outcome.metadata?.mimeType).toBe('text/csv')
    // The loser was cancelled; its partial file removed; the winner saved at the target.
    expect(downloads.cancelled).toContain(101)
    expect(downloads.downloaded[0]?.filename).toBe(`${DOWNLOAD_SUBFOLDER}/statement.pdf`)
    const table = (await loadDownloadMethods()) as DownloadMethodTable
    expect(table['portal.supplier.example|role=link[name="Download"]']?.method).toBe('blob-catch')
  })
})

describe('awaitDownload: watch wins (task 7.3)', () => {
  let driver: MemoryDriver
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('completion reports metadata only; the rename carries the subfolder name', async () => {
    const { hooks, downloads } = makeDeps(BUTTON_REPLY)
    const token = await armFor(hooks)
    const pending = hooks.awaitDownload(token, FAR_FUTURE)

    // The determining handler renames the armed session's download.
    const suggested = downloads.determine(7, 'https://portal.supplier.example/download/form', 'report.pdf')
    expect(suggested).toEqual([{ id: 7, filename: `${DOWNLOAD_SUBFOLDER}/statement.pdf` }])
    downloads.createdListeners.forEach((listener) => listener({ id: 7, url: 'https://portal.supplier.example/download/form', mime: 'application/pdf', totalBytes: 4096 }))
    // A download from ANOTHER origin gets no rename (unloads itself for it).
    const otherSuggested = downloads.determine(8, 'https://unrelated.example/x.zip', 'x.zip', { referrer: 'https://unrelated.example/' })
    expect(otherSuggested).toEqual([null])
    // Completion.
    downloads.changedListeners.forEach((listener) => listener({ id: 7, state: { current: 'complete' }, filename: { current: '/downloads/BrowserWorkflowAutomation/statement.pdf' } }))

    const outcome = await pending
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.method).toBe('watch')
    expect(outcome.bytes).toBeUndefined() // metadata only
    expect(outcome.metadata).toEqual({ filename: '/downloads/BrowserWorkflowAutomation/statement.pdf', mimeType: 'application/pdf', bytes: 4096 })
    // The claim is released after the outcome.
    expect(hooks.holdsClaim()).toBe(false)
    expect(downloads.determiningListeners).toHaveLength(0)
  })

  test('a file served from another address than the page is recognised', async () => {
    const { hooks, downloads } = makeDeps(BUTTON_REPLY)
    const token = await hooks.armDownload(['fetch', 'blob-catch', 'watch'], { targetLocators: ['role=button[name=Download]'] })
    const pending = hooks.awaitDownload(token, FAR_FUTURE)
    const file = 'https://files.cdn.example/i/42'
    // This extension's own save, and a file of another page, are not it.
    expect(downloads.determine(1, 'blob:chrome-extension://abc/1', 'x.bin', { byExtensionId: 'abc' })).toEqual([null])
    expect(downloads.determine(2, file, 'other.pdf', { referrer: 'https://unrelated.example/' })).toEqual([null])
    // The page started it; without any given name the site's own name stays.
    expect(downloads.determine(3, file, 'invoice-42.pdf', { referrer: 'https://portal.supplier.example/' })).toEqual([{ id: 3, filename: `${DOWNLOAD_SUBFOLDER}/invoice-42.pdf` }])
    downloads.changedListeners.forEach((listener) => listener({ id: 3, state: { current: 'complete' } }))
    expect(await pending).toMatchObject({ ok: true, method: 'watch' })
  })

  test('a download whose page hides itself is taken only while nothing else was', async () => {
    const { hooks, downloads } = makeDeps(BUTTON_REPLY)
    await armFor(hooks)
    expect(downloads.determine(1, 'https://files.cdn.example/1', 'a.pdf')).toEqual([{ id: 1, filename: `${DOWNLOAD_SUBFOLDER}/statement.pdf` }])
    expect(downloads.determine(2, 'https://files.cdn.example/2', 'b.pdf')).toEqual([null])
  })

  test('a plain link to a file at another address is clicked and watched, not fetched', async () => {
    const { hooks } = makeDeps({ ...PLAIN_LINK_REPLY, href: 'https://files.cdn.example/statement.pdf' })
    expect((await armFor(hooks)).requiresClick).toBe(true)
    expect(hooks.holdsClaim()).toBe(true)
  })

  test('an interrupted download fails interrupted with best-effort partial cleanup', async () => {
    const { hooks, downloads } = makeDeps(BUTTON_REPLY)
    downloads.items.push({ id: 9, error: 'NETWORK_FAILED', state: 'interrupted' })
    const token = await armFor(hooks)
    const pending = hooks.awaitDownload(token, FAR_FUTURE)

    downloads.determine(9, 'https://portal.supplier.example/download/form', 'report.pdf')
    downloads.createdListeners.forEach((listener) => listener({ id: 9, url: 'https://portal.supplier.example/download/form' }))
    downloads.changedListeners.forEach((listener) => listener({ id: 9, state: { current: 'interrupted' } }))

    const outcome = await pending
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.reason).toBe('interrupted')
    expect(outcome.message).toContain('NETWORK_FAILED')
    // No partial file is reported: removeFile + erase ran (best effort).
    expect(downloads.removedFiles).toContain(9)
    expect(downloads.erased).toContain(9)
  })

  test('a completion delta that arrived BEFORE awaitDownload still settles the watch (race guard)', async () => {
    const { hooks, downloads } = makeDeps(BUTTON_REPLY)
    const token = await armFor(hooks)
    // The page's download starts and finishes while the executor is still
    // inside its dispatch round-trip — deltas fire before awaitDownload.
    downloads.determine(11, 'https://portal.supplier.example/download/form', 'report.pdf')
    downloads.createdListeners.forEach((listener) => listener({ id: 11, url: 'https://portal.supplier.example/download/form', mime: 'application/pdf', totalBytes: 4096 }))
    downloads.changedListeners.forEach((listener) => listener({ id: 11, state: { current: 'complete' }, filename: { current: '/downloads/BrowserWorkflowAutomation/statement.pdf' } }))

    const outcome = await hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    expect(outcome.method).toBe('watch')
    expect(outcome.metadata).toEqual({ filename: '/downloads/BrowserWorkflowAutomation/statement.pdf', mimeType: 'application/pdf', bytes: 4096 })
  })

  test('a user-cancelled download reports cancelled', async () => {
    const { hooks, downloads } = makeDeps(BUTTON_REPLY)
    downloads.items.push({ id: 10, error: 'USER_CANCELED', state: 'interrupted' })
    const token = await armFor(hooks)
    const pending = hooks.awaitDownload(token, FAR_FUTURE)

    downloads.determine(10, 'https://portal.supplier.example/download/form', 'report.pdf')
    downloads.createdListeners.forEach((listener) => listener({ id: 10, url: 'https://portal.supplier.example/download/form' }))
    downloads.changedListeners.forEach((listener) => listener({ id: 10, state: { current: 'interrupted' } }))

    const outcome = await pending
    expect(outcome.ok).toBe(false)
    if (outcome.ok) return
    expect(outcome.reason).toBe('cancelled')
  })

  test('a failed narrowed attempt clears the table entry so the next run falls back', async () => {
    const { hooks } = makeDeps(BUTTON_REPLY)
    await recordDownloadMethod('portal.supplier.example', 'role=link[name="Download"]', 'watch')
    const token = await armFor(hooks) // narrowed to ['watch']
    const outcome = await hooks.awaitDownload(token, new Date('2026-03-01T05:59:00.000Z')) // deadline
    expect(outcome.ok).toBe(false)
    const table = await loadDownloadMethods()
    expect(table['portal.supplier.example|role=link[name="Download"]']).toBeUndefined()
  })
})

/* ------------------------------------------------------------------ */
/* Name derivation (task 7.5)                                          */
/* ------------------------------------------------------------------ */

describe('save-name derivation', () => {
  let driver: MemoryDriver
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  test('saveAs absent → the anchor suggested name; then href basename; then timestamped default', async () => {
    const base = makeDeps(PLAIN_LINK_REPLY)
    const hooksWithoutAnything = createChromeDownloadHooks({
      ...base.deps,
    })
    const token = await hooksWithoutAnything.armDownload(['fetch', 'blob-catch', 'watch'], { siteKey: '', targetSignature: '', targetLocators: ['role=link[name="Download"]'] })
    const outcome = await hooksWithoutAnything.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true)
    // Derived from the anchor's suggested name.
    expect(base.downloads.downloaded[0]?.filename).toBe(`${DOWNLOAD_SUBFOLDER}/statement-2026-01.pdf`)

    const noSuggestion = makeDeps({ matched: true, isPlainLink: true, href: 'https://portal.supplier.example/files/annual-report-2026.pdf' })
    const hooksNoSuggestion = createChromeDownloadHooks({ ...noSuggestion.deps })
    const token2 = await hooksNoSuggestion.armDownload(['fetch', 'blob-catch', 'watch'], { targetLocators: ['role=link[name="Download"]'] })
    await hooksNoSuggestion.awaitDownload(token2, FAR_FUTURE)
    expect(noSuggestion.downloads.downloaded[0]?.filename).toBe(`${DOWNLOAD_SUBFOLDER}/annual-report-2026.pdf`)
  })

  test('path-traversal segments in saveAs are sanitized (the subfolder stays intact)', async () => {
    const { hooks, downloads } = makeDeps(PLAIN_LINK_REPLY)
    const token = await hooks.armDownload(['fetch', 'blob-catch', 'watch'], {
      saveName: '../../etc/steal.pdf',
      siteKey: '',
      targetSignature: '',
      targetLocators: ['role=link[name="Download"]'],
    })
    await hooks.awaitDownload(token, FAR_FUTURE)
    expect(downloads.downloaded[0]?.filename).toBe(`${DOWNLOAD_SUBFOLDER}/etc/steal.pdf`)
  })

  test('unknown site/target identity skips the table entirely', async () => {
    const { hooks } = makeDeps(PLAIN_LINK_REPLY)
    const token = await hooks.armDownload(['fetch', 'blob-catch', 'watch'], { siteKey: '', targetSignature: '', targetLocators: ['role=link[name="Download"]'] })
    await hooks.awaitDownload(token, FAR_FUTURE)
    expect((await loadDownloadMethods()) as DownloadMethodTable).toEqual({})
  })
})

/* ------------------------------------------------------------------ */
/* Wire types round-trip sanity                                        */
/* ------------------------------------------------------------------ */

describe('method vocabulary', () => {
  test('the three methods are the port vocabulary', () => {
    const methods: DownloadMethod[] = ['fetch', 'blob-catch', 'watch']
    expect(methods).toHaveLength(3)
  })
})

/* ------------------------------------------------------------------ */
/* Attachment keeping (add-email-file-attachments task 3.1)             */
/* ------------------------------------------------------------------ */

describe('attachment keeping (add-email-file-attachments task 3.1)', () => {
  let driver: MemoryDriver
  beforeEach(() => {
    driver = new MemoryDriver()
    setStorageDriver(driver)
  })

  /** makeDeps plus the attachment seams: activeRunId + a store-attachment observer. */
  function makeAttachDeps(targetReply: Parameters<typeof makeDeps>[0] = {}, runId: string | null = 'run-77') {
    const made = makeDeps(targetReply)
    const storeMessages: unknown[] = []
    const baseSendMessage = made.deps.sendMessage
    made.deps.sendMessage = async (message: unknown) => {
      if ((message as { type?: string }).type === 'store-attachment') {
        storeMessages.push(message)
        return { type: 'store-attachment-result', runId: (message as { runId: string }).runId, stepId: (message as { stepId: string }).stepId, ok: true }
      }
      return baseSendMessage(message)
    }
    made.deps.activeRunId = async () => runId
    return { ...made, storeMessages }
  }

  test('an attach-source step captured by FETCH (≤10 MB) stores its bytes and records the ref', async () => {
    const { hooks, storeMessages } = makeAttachDeps(PLAIN_LINK_REPLY)
    const token = await hooks.armDownload(['fetch', 'blob-catch', 'watch'], {
      saveName: 'statement.pdf',
      siteKey: '',
      targetSignature: '',
      targetLocators: ['role=link[name="Download"]'],
      attach: { stepId: 's2' },
    })
    const outcome = await hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true)

    // The offscreen store got the bytes (the request shape is the pinned one).
    expect(storeMessages).toHaveLength(1)
    expect(storeMessages[0]).toMatchObject({ type: 'store-attachment', runId: 'run-77', stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf' })
    expect(typeof (storeMessages[0] as { base64: string }).base64).toBe('string')

    // The ref the outcome reporter consumes (the once-token's metadata).
    const refs = await loadStoredAttachments('run-77')
    expect(refs).toEqual([{ runId: 'run-77', stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 12 }])
  })

  test('the same treatment applies to a BLOB-CATCH win (the race path calls deliverBytes too)', async () => {
    const made = makeAttachDeps(BUTTON_REPLY)
    // Emits a blob capture on demand (the emitBlobCapture helper of makeDeps).
    const token = await made.hooks.armDownload(['blob-catch', 'watch'], {
      saveName: 'export.csv',
      siteKey: '',
      targetSignature: '',
      attach: { stepId: 's3' },
    })
    // The subscription is installed at ARM time; fire the capture, then await.
    made.emitBlobCapture(token.id)
    const outcome = await made.hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.method).toBe('blob-catch')

    expect(made.storeMessages).toHaveLength(1)
    expect(made.storeMessages[0]).toMatchObject({ type: 'store-attachment', runId: 'run-77', stepId: 's3', filename: 'export.csv', mime: 'text/csv' })
    expect((await loadStoredAttachments('run-77')).map((ref) => ref.stepId)).toEqual(['s3'])
  })

  test('a capture over the 10 MB cap is NOT stored (the step log note explains it; the hook pre-caps)', async () => {
    const byteLength = 11 * 1024 * 1024
    const bigBase64 = Buffer.from(new Uint8Array(byteLength)).toString('base64')
    const made = makeAttachDeps(PLAIN_LINK_REPLY)
    const baseContent = made.deps.contentCommand
    made.deps.contentCommand = async (command) =>
      command.type === 'fetch-download-url'
        ? { type: 'download-fetch-result', ok: true, bytesBase64: bigBase64, mime: 'application/pdf', byteLength }
        : baseContent(command)
    const token = await made.hooks.armDownload(['fetch'], {
      saveName: 'big.pdf',
      siteKey: '',
      targetSignature: '',
      targetLocators: ['role=link[name="Download"]'],
      attach: { stepId: 's2' },
    })
    const outcome = await made.hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true) // the download itself is fine — only the attachment is skipped

    expect(made.storeMessages).toHaveLength(0)
    expect(await loadStoredAttachments('run-77')).toEqual([])
  })

  test('a watch-method win never stores (metadata only — deliverBytes is never reached)', async () => {
    const made = makeAttachDeps(BUTTON_REPLY)
    // Narrow to watch only: no blob arm, so the watcher is the sole method.
    const token = await made.hooks.armDownload(['watch'], { saveName: 'file.bin', siteKey: '', targetSignature: '', attach: { stepId: 's2' } })
    made.downloads.downloaded.length = 0
    // Fire a completion delta for a watched download of this arm's origin.
    const determining = made.downloads.determiningListeners[0]
    determining?.({ id: 5, url: 'https://portal.supplier.example/file.bin', filename: 'file.bin' }, () => {})
    for (const listener of [...made.downloads.changedListeners]) {
      listener({ id: 5, state: { current: 'complete' }, filename: { current: '/downloads/BrowserWorkflowAutomation/file.bin' } })
    }
    const outcome = await made.hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true)
    if (outcome.ok) expect(outcome.method).toBe('watch')

    expect(made.storeMessages).toHaveLength(0)
    expect(await loadStoredAttachments('run-77')).toEqual([])
  })

  test('no attach option: byte-identical behavior — no store message, no ref', async () => {
    const { hooks, storeMessages } = makeAttachDeps(PLAIN_LINK_REPLY)
    const token = await hooks.armDownload(['fetch'], { saveName: 'statement.pdf', siteKey: '', targetSignature: '', targetLocators: ['role=link[name="Download"]'] })
    const outcome = await hooks.awaitDownload(token, FAR_FUTURE)
    expect(outcome.ok).toBe(true)
    expect(storeMessages).toHaveLength(0)
    expect(await loadStoredAttachments('run-77')).toEqual([])
  })

  test('no active run id (the store key is unknowable): nothing is kept', async () => {
    const { hooks, storeMessages } = makeAttachDeps(PLAIN_LINK_REPLY, null)
    const token = await hooks.armDownload(['fetch'], { saveName: 'statement.pdf', siteKey: '', targetSignature: '', targetLocators: ['role=link[name="Download"]'], attach: { stepId: 's2' } })
    await hooks.awaitDownload(token, FAR_FUTURE)
    expect(storeMessages).toHaveLength(0)
    expect(await loadStoredAttachments('run-77')).toEqual([])
  })

  test('a store refusal leaves the ref — the delivery loop drops the byteless entry loudly (ref-first ordering)', async () => {
    const made = makeAttachDeps(PLAIN_LINK_REPLY)
    const baseSendMessage = made.deps.sendMessage
    made.deps.sendMessage = async (message: unknown) => {
      if ((message as { type?: string }).type === 'store-attachment') {
        return { type: 'store-attachment-result', runId: 'run-77', stepId: 's2', ok: false, error: 'idb closed' }
      }
      return baseSendMessage(message)
    }
    const token = await made.hooks.armDownload(['fetch'], { saveName: 'statement.pdf', siteKey: '', targetSignature: '', targetLocators: ['role=link[name="Download"]'], attach: { stepId: 's2' } })
    await made.hooks.awaitDownload(token, FAR_FUTURE)

    // The ref was recorded (before the store round trip — the race-safe
    // order); the delivery loop is the one that drops byteless entries.
    expect(await loadStoredAttachments('run-77')).toEqual([
      { runId: 'run-77', stepId: 's2', filename: 'statement.pdf', mime: 'application/pdf', sizeBytes: 12 },
    ])
  })
})
