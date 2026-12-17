// @vitest-environment jsdom
/**
 * The content script's download-command surface (task group 7) and the
 * save_page command (task 7.7): the additive commands answered before the
 * frozen protocol guard — target resolution, the page fetch (reply channel
 * held open), the blob-catch forwarder arm/disarm (MAIN-world CustomEvents
 * forwarded to the background tagged with the arm id), disarm on teardown,
 * and the save-page serialization reply.
 */

import { describe, expect, test } from 'vitest'
import { armBlobCatchForwarder, startInpage, type InpageRuntime } from './inpage'
import { BLOB_CAPTURE_EVENT, type BlobCaptureDetail } from './blobCatch'
import type { DownloadCommand, SavePageCommand } from './inpageCore'

class FakeRuntime implements InpageRuntime {
  readonly listeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void> = []
  readonly sent: unknown[] = []
  onMessage = {
    addListener: (listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void) => {
      this.listeners.push(listener)
    },
  }
  sendMessage = async (message: unknown) => {
    this.sent.push(message)
    return { type: 'noop' }
  }
  receive(message: unknown): { reply?: unknown } {
    const holder: { reply?: unknown } = {}
    for (const listener of [...this.listeners]) {
      const keepOpen = listener(message, {}, (reply?: unknown) => {
        holder.reply = reply
      })
      void keepOpen
    }
    return holder
  }
}

function command(type: Extract<DownloadCommand, { type: 'resolve-download-target' | 'fetch-download-url' | 'arm-blob-catch' | 'disarm-blob-catch' }>['type'], extra: Record<string, unknown> = {}): DownloadCommand {
  return { type, runId: 'run-1', stepId: 'pull', ...extra } as DownloadCommand
}

describe('download commands in startInpage', () => {
  test('resolve-download-target answers with the target classification', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    const base = doc.createElement('base')
    base.setAttribute('href', 'https://portal.example/statements')
    doc.head.appendChild(base)
    doc.body.innerHTML = '<a href="/files/statement-2026-01.pdf">Download</a>'

    startInpage(runtime, doc)
    const { reply } = runtime.receive(command('resolve-download-target', { locators: ['role=link[name="Download"]'] }))
    expect(reply).toMatchObject({
      type: 'download-target-result',
      matched: true,
      isPlainLink: true,
      href: 'https://portal.example/files/statement-2026-01.pdf',
      suggestedName: 'statement-2026-01.pdf',
    })
  })

  test('fetch-download-url answers asynchronously (the channel stays open) with the bytes', async () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    const base = doc.createElement('base')
    base.setAttribute('href', 'https://portal.example/statements')
    doc.head.appendChild(base)

    // The handler fetches through the page's own global — stub it so the
    // test needs no network (restored in the finally below).
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('%PDF-1.4', { status: 200, headers: { 'content-type': 'application/pdf' } })) as typeof fetch
    try {
      startInpage(runtime, doc)
      const holder: { reply?: unknown } = {}
      let keepOpen = false
      for (const listener of [...runtime.listeners]) {
        const result = listener(command('fetch-download-url', { url: 'https://portal.example/files/statement.pdf' }), {}, (reply?: unknown) => {
          holder.reply = reply
        })
        if (result === true) keepOpen = true
      }
      expect(keepOpen).toBe(true) // async reply
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(holder.reply).toMatchObject({ type: 'download-fetch-result', ok: true, mime: 'application/pdf' })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('arm-blob-catch forwards MAIN-world captures to the background tagged with the arm id', async () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    startInpage(runtime, doc)

    const { reply } = runtime.receive(command('arm-blob-catch', { armId: 'arm-7' }))
    expect(reply).toMatchObject({ type: 'download-blob-catch-result', ok: true })

    // The MAIN-world catcher fires its window event with a JSON-string
    // detail (objects do not cross the world boundary); the forwarder relays it.
    const detail: BlobCaptureDetail = { url: 'blob:https://portal.example/1', mime: 'text/csv', bytesBase64: 'Y3N2LGRhdGE=', byteLength: 8 }
    window.dispatchEvent(new CustomEvent(BLOB_CAPTURE_EVENT, { detail: JSON.stringify(detail) }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(runtime.sent).toContainEqual({ type: 'download-blob-captured', armId: 'arm-7', bytesBase64: 'Y3N2LGRhdGE=', mime: 'text/csv', byteLength: 8 })
  })

  test('the forwarder also tolerates object details (same-world dispatch)', async () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    startInpage(runtime, doc)
    runtime.receive(command('arm-blob-catch', { armId: 'arm-8' }))
    const detail: BlobCaptureDetail = { url: 'blob:x', mime: 'text/plain', bytesBase64: 'aGk=', byteLength: 2 }
    window.dispatchEvent(new CustomEvent(BLOB_CAPTURE_EVENT, { detail }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(runtime.sent).toContainEqual({ type: 'download-blob-captured', armId: 'arm-8', bytesBase64: 'aGk=', mime: 'text/plain', byteLength: 2 })
  })

  test('disarm-blob-catch stops the forwarding (and teardown disarms)', async () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    const stop = startInpage(runtime, doc)

    runtime.receive(command('arm-blob-catch', { armId: 'arm-1' }))
    stop() // teardown disarms the forwarder
    // The MAIN-world catcher fires its window event with a JSON-string
    // detail (objects do not cross the world boundary); the forwarder relays it.
    const detail: BlobCaptureDetail = { url: 'blob:x', mime: 'text/csv', bytesBase64: 'eA==', byteLength: 1 }
    window.dispatchEvent(new CustomEvent(BLOB_CAPTURE_EVENT, { detail: JSON.stringify(detail) }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(runtime.sent.filter((message) => (message as { type?: string }).type === 'download-blob-captured')).toEqual([])
  })

  test('armBlobCatchForwarder tags captures with ITS arm id only', async () => {
    const runtime = new FakeRuntime()
    const disarm = armBlobCatchForwarder(runtime, 'arm-9')
    const detail: BlobCaptureDetail = { url: 'blob:x', mime: 'text/plain', bytesBase64: 'aGk=', byteLength: 2 }
    window.dispatchEvent(new CustomEvent(BLOB_CAPTURE_EVENT, { detail }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(runtime.sent).toContainEqual({ type: 'download-blob-captured', armId: 'arm-9', bytesBase64: 'aGk=', mime: 'text/plain', byteLength: 2 })
    disarm()
    runtime.sent.length = 0
    window.dispatchEvent(new CustomEvent(BLOB_CAPTURE_EVENT, { detail }))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(runtime.sent).toEqual([])
  })
})

describe('the save-page command in startInpage (task 7.7)', () => {
  test('save-page answers asynchronously (the channel stays open) with the serialized html', async () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('Statements')
    doc.body.innerHTML = '<h1>Snapshot</h1><script>alert(1)</script>'
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async () => new Response('body{}', { status: 200, headers: { 'content-type': 'text/css' } })) as typeof fetch
    try {
      startInpage(runtime, doc)
      const holder: { reply?: unknown } = {}
      let keepOpen = false
      const saveCommand: SavePageCommand = { type: 'save-page', runId: 'run-1', stepId: 'archive', kind: 'html' }
      for (const listener of [...runtime.listeners]) {
        const result = listener(saveCommand, {}, (reply?: unknown) => {
          holder.reply = reply
        })
        if (result === true) keepOpen = true
      }
      expect(keepOpen).toBe(true) // the serialization is async
      await new Promise((resolve) => setTimeout(resolve, 5))
      expect(holder.reply).toMatchObject({ type: 'save-page-result', ok: true, kind: 'html', mime: 'text/html' })
      const reply = holder.reply as { html?: string; stats?: { scriptsRemoved?: number; hiddenSkipped?: number; framesSkipped?: number } }
      expect(reply.html).toContain('<h1>Snapshot</h1>')
      expect(reply.html).not.toContain('<script')
      expect(reply.stats?.scriptsRemoved).toBe(1)
      // fix-save-page-visible-text (task 1.3): the html snapshot keeps
      // everything, so the exclusion counters ride as zeros.
      expect(reply.stats?.hiddenSkipped).toBe(0)
      expect(reply.stats?.framesSkipped).toBe(0)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  test('the text kind answers with the visible-text serialization and its stats', async () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('Statements')
    doc.body.innerHTML = '<p>Month   Amount</p>'
    startInpage(runtime, doc)
    const holder: { reply?: unknown } = {}
    const saveCommand: SavePageCommand = { type: 'save-page', runId: 'run-1', stepId: 'archive', kind: 'text' }
    for (const listener of [...runtime.listeners]) {
      listener(saveCommand, {}, (reply?: unknown) => {
        holder.reply = reply
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 5)) // the async reply
    // fix-save-page-visible-text (task 1.3): the text reply carries the
    // stats like the html reply does (this page has nothing to exclude).
    expect(holder.reply).toEqual({
      type: 'save-page-result',
      ok: true,
      kind: 'text',
      text: 'Statements\n\nMonth Amount',
      mime: 'text/plain',
      stats: {
        stylesheetsInlined: 0,
        stylesheetsKept: 0,
        stylesheetsFailed: 0,
        importsSkipped: 0,
        imagesInlined: 0,
        imagesSkipped: 0,
        scriptsRemoved: 0,
        hiddenSkipped: 0,
        framesSkipped: 0,
      },
    })
  })
})

/* ------------------------------------------------------------------ */
/* within scopes + counts across the messaging boundary                 */
/* (harden-run-correctness: read-page resolves the scope and reports    */
/* counts; dispatch-event re-resolves the scope and acts inside it)     */
/* ------------------------------------------------------------------ */

describe('read-page + dispatch-event with a within scope', () => {
  const SCOPED_HTML = `
    <table>
      <tr><td>September 2026</td><td><a id="sep">Download</a></td></tr>
      <tr><td>October 2026</td><td><a id="oct">Download</a></td></tr>
    </table>
  `

  test('read-page forwards the target\u2019s within scope and reports matchCount on the result', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = SCOPED_HTML
    startInpage(runtime, doc)

    let reply: { type: string; result: { matched: boolean; matchCount?: number; scope?: unknown; text?: string } } | undefined
    for (const listener of runtime.listeners) {
      listener({ type: 'read-page', runId: 'r', stepId: 's', target: { locators: ['css=a'], within: { role: 'row', containsText: 'October 2026' } } }, {}, (r?: unknown) => {
        reply = r as typeof reply
      })
    }
    expect(reply?.type).toBe('read-page-result')
    expect(reply?.result.matched).toBe(true)
    expect(reply?.result.matchCount).toBe(1)
    expect(reply?.result.scope).toBeUndefined()
  })

  test('read-page reports the scope outcome when the container is ambiguous', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = `<table>
      <tr><td>October 2026 statement</td><td><a href="#">Download</a></td></tr>
      <tr><td>October 2026 receipt</td><td><a href="#">Download</a></td></tr>
    </table>`
    startInpage(runtime, doc)

    let reply: { type: string; result: { matched: boolean; scope?: { kind: string; count: number } } } | undefined
    for (const listener of runtime.listeners) {
      listener({ type: 'read-page', runId: 'r', stepId: 's', target: { locators: ['css=a'], within: { role: 'row', containsText: 'October 2026' } } }, {}, (r?: unknown) => {
        reply = r as typeof reply
      })
    }
    expect(reply?.type).toBe('read-page-result')
    expect(reply?.result.matched).toBe(false)
    expect(reply?.result.scope).toEqual({ kind: 'ambiguous', count: 2 })
  })

  test('resolve-locator answers with the counted match for the dispatch routing', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = '<button>Save</button><button>Save</button>'
    startInpage(runtime, doc)

    let reply: { type: string; matched: boolean; matchCount?: number } | undefined
    for (const listener of runtime.listeners) {
      listener({ type: 'resolve-locator', runId: 'r', stepId: 's', locators: ['role=button[name="Save"]'] }, {}, (r?: unknown) => {
        reply = r as typeof reply
      })
    }
    expect(reply?.type).toBe('resolve-locator-result')
    expect(reply?.matched).toBe(true)
    expect(reply?.matchCount).toBe(2)
  })

  test('dispatch-event with the same scope re-resolves the container and acts INSIDE it (October, not September)', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = SCOPED_HTML
    startInpage(runtime, doc)

    let clicks: string[] = []
    doc.addEventListener('click', (event) => {
      const target = event.target as Element | null
      clicks = [...clicks, target?.id ?? '']
    })

    let reply: { type: string; ok: boolean; error?: string } | undefined
    for (const listener of runtime.listeners) {
      listener(
        { type: 'dispatch-event', runId: 'r', stepId: 's', locator: 'css=a', event: { kind: 'click' }, within: { role: 'row', containsText: 'October 2026' } },
        {},
        (r?: unknown) => {
          reply = r as typeof reply
        },
      )
    }
    expect(reply?.type).toBe('dispatch-event-result')
    expect(reply?.ok).toBe(true)
    expect(clicks).toEqual(['oct'])
  })

  test('dispatch-event with an ambiguous scope refuses without acting (no first-match guess)', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = `<table>
      <tr><td>October 2026 statement</td><td><a id="a1">Download</a></td></tr>
      <tr><td>October 2026 receipt</td><td><a id="a2">Download</a></td></tr>
    </table>`
    startInpage(runtime, doc)

    const clicked: string[] = []
    doc.addEventListener('click', (event) => clicked.push((event.target as Element).id))

    let reply: { type: string; ok: boolean; error?: string } | undefined
    for (const listener of runtime.listeners) {
      listener(
        { type: 'dispatch-event', runId: 'r', stepId: 's', locator: 'css=a', event: { kind: 'click' }, within: { role: 'row', containsText: 'October 2026' } },
        {},
        (r?: unknown) => {
          reply = r as typeof reply
        },
      )
    }
    expect(reply?.type).toBe('dispatch-event-result')
    expect(reply?.ok).toBe(false)
    expect(reply?.error).toContain('2 containers')
    expect(clicked).toEqual([])
  })

  test('dispatch-event without a scope keeps the document-order behaviour (legacy senders)', () => {
    const runtime = new FakeRuntime()
    const doc = document.implementation.createHTMLDocument('t')
    doc.body.innerHTML = '<button id="first">Save</button><button id="second">Save</button>'
    startInpage(runtime, doc)

    const clicked: string[] = []
    doc.addEventListener('click', (event) => clicked.push((event.target as Element).id))
    let reply: { type: string; ok: boolean } | undefined
    for (const listener of runtime.listeners) {
      listener({ type: 'dispatch-event', runId: 'r', stepId: 's', locator: 'role=button[name="Save"]', event: { kind: 'click' } }, {}, (r?: unknown) => {
        reply = r as typeof reply
      })
    }
    expect(reply?.ok).toBe(true)
    expect(clicked).toEqual(['first'])
  })
})

describe('a payment button in a run (add-ai-judged-steps 7.1)', () => {
  test('the click is refused with the name, and is not tried again when the button changes its name', async () => {
    const runtime = new FakeRuntime()
    document.body.innerHTML = '<button id="pay">Pay now</button>'
    const button = document.getElementById('pay') as HTMLElement
    let clicks = 0
    button.addEventListener('click', () => (clicks += 1))
    startInpage(runtime, document)
    const { reply } = runtime.receive({ type: 'dispatch-event', runId: 'r', stepId: 's', locator: 'css=#pay', event: { kind: 'click' } })
    expect(reply).toMatchObject({ type: 'dispatch-event-result', ok: false, paymentButton: 'Pay now' })
    button.textContent = 'Please wait'
    await new Promise((resolve) => setTimeout(resolve, 1_300))
    expect(clicks).toBe(0)
    document.body.innerHTML = ''
  })
})
