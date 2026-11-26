// @vitest-environment jsdom
/**
 * The content script's download-command surface (task group 7): the four
 * additive commands answered before the frozen protocol guard — target
 * resolution, the page fetch (reply channel held open), the blob-catch
 * forwarder arm/disarm (MAIN-world CustomEvents forwarded to the background
 * tagged with the arm id), and disarm on teardown.
 */

import { describe, expect, test } from 'vitest'
import { armBlobCatchForwarder, startInpage, type InpageRuntime } from './inpage'
import { BLOB_CAPTURE_EVENT, type BlobCaptureDetail } from './blobCatch'
import type { DownloadCommand } from './inpageCore'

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
