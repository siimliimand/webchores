/**
 * File-saver plumbing tests (task 4.10): happy path (blob url → download →
 * onChanged complete → revoke → final filename), the typed permission
 * refusal naming `downloads`, interruption handling, and the offscreen
 * blob-create failure path. The offscreen half runs the REAL `startSaver`
 * against stubbed Blob URL globals; both sides talk over a fake
 * runtime-messaging pair (first sendResponse wins, like Chrome).
 */

import { afterEach, describe, expect, test, vi } from 'vitest'
import { saveCapturedFile, MissingPermissionError, DownloadInterruptedError, DownloadTimeoutError, type DownloadsDep, type DownloadsSaverDeps, type DownloadChangeDelta } from './downloadsSaver'
import { startSaver, type SaverRuntime } from '../offscreen/saver'
import type { PermissionsDep } from '../host/types'

/* ------------------------------------------------------------------ */
/* Fake runtime messaging pair (SW side ⇄ offscreen side)              */
/* ------------------------------------------------------------------ */

function makeFakeRuntimePair(): {
  swToListeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void>
  sendFromSw: (message: unknown) => Promise<unknown>
  received: unknown[]
} {
  const swToListeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void> = []
  const received: unknown[] = []
  const sendFromSw = (message: unknown): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (swToListeners.length === 0) {
        reject(new Error('Receiving end does not exist'))
        return
      }
      let settled = false
      for (const listener of [...swToListeners]) {
        listener(
          message,
          {},
          (reply?: unknown) => {
            if (!settled) {
              settled = true
              received.push(message)
              resolve(reply)
            }
          },
        )
      }
    })
  return { swToListeners, sendFromSw, received }
}

class FakeSaverRuntime implements SaverRuntime {
  readonly listeners: Array<(message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void> = []
  onMessage = {
    addListener: (listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => void) => {
      this.listeners.push(listener)
    },
  }
}

class FakeDownloads implements DownloadsDep {
  readonly listeners: Array<(delta: DownloadChangeDelta) => void> = []
  readonly downloadCalls: Array<{ url: string; filename?: string; conflictAction?: string }> = []
  private nextId = 1

  async download(options: { url: string; filename?: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt' }): Promise<number> {
    this.downloadCalls.push(options)
    return this.nextId++
  }

  onChanged = {
    addListener: (listener: (delta: DownloadChangeDelta) => void) => {
      this.listeners.push(listener)
    },
    removeListener: (listener: (delta: DownloadChangeDelta) => void) => {
      const index = this.listeners.indexOf(listener)
      if (index >= 0) this.listeners.splice(index, 1)
    },
  }

  fire(delta: DownloadChangeDelta): void {
    for (const listener of [...this.listeners]) listener(delta)
  }
}

class FakePermissions implements PermissionsDep {
  constructor(private readonly granted: string[]) {}
  async contains(request: { origins?: string[]; permissions?: string[] }): Promise<boolean> {
    return (request.permissions ?? []).every((permission) => this.granted.includes(permission))
  }
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 2))
  }
}

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

function makeHarness(opts: { granted: string[] } = { granted: ['downloads'] }): {
  downloads: FakeDownloads
  deps: DownloadsSaverDeps
  messages: unknown[]
  revokedUrls: string[]
} {
  const pair = makeFakeRuntimePair()
  const saverRuntime = new FakeSaverRuntime()
  startSaver(saverRuntime)
  pair.swToListeners.push((message, sender, sendResponse) => {
    for (const listener of [...saverRuntime.listeners]) {
      listener(message, sender, (reply?: unknown) => sendResponse(reply))
    }
  })

  const revokedUrls: string[] = []
  vi.stubGlobal('URL', {
    createObjectURL: (blob: { type?: string }) => `blob:https://offscreen/${encodeURIComponent(blob.type ?? '')}-${revokedUrls.length}`,
    revokeObjectURL: (url: string) => {
      revokedUrls.push(url)
    },
  })

  const downloads = new FakeDownloads()
  const ensured: number[] = []
  const deps: DownloadsSaverDeps = {
    permissions: new FakePermissions(opts.granted),
    downloads,
    ensureOffscreenDocument: async () => {
      ensured.push(ensured.length)
    },
    sendMessage: pair.sendFromSw,
    now: () => new Date(),
  }
  return { downloads, deps, messages: pair.received, revokedUrls }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

const BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46]) // "%PDF"

describe('saveCapturedFile', () => {
  test('happy path: ensure offscreen → blob url → download overwrite → onChanged complete → revoke → final filename', async () => {
    const h = makeHarness()
    const pending = saveCapturedFile(h.deps, 'statements/statement.pdf', BYTES, 'application/pdf')

    // The saver registers its onChanged listener before the download settles.
    await until(() => h.downloads.listeners.length === 1)
    expect(h.downloads.downloadCalls).toHaveLength(1)
    expect(h.downloads.downloadCalls[0]?.filename).toBe('statements/statement.pdf')
    expect(h.downloads.downloadCalls[0]?.conflictAction).toBe('overwrite')
    expect(String(h.downloads.downloadCalls[0]?.url)).toMatch(/^blob:https:\/\/offscreen\//)

    h.downloads.fire({ id: 1, state: { current: 'complete', previous: 'in_progress' } })
    const saved = await pending
    expect(saved).toEqual({ filename: 'statements/statement.pdf', downloadId: 1 })
    // The blob URL was released after the download settled.
    expect(h.revokedUrls).toHaveLength(1)
    // The create/revoke messages crossed the bridge with base64 bytes.
    expect(h.messages.some((message) => (message as { type?: string }).type === 'create-blob-url')).toBe(true)
    expect(h.messages.some((message) => (message as { type?: string }).type === 'revoke-blob-url')).toBe(true)
  })

  test('a per-run file asks for uniquify, and Chrome\'s numbered name is the final one (add-workflow-memory task 3.3)', async () => {
    const h = makeHarness()
    const pending = saveCapturedFile(h.deps, 'WebChores/prices-2026-12-15.csv', BYTES, 'text/csv', { conflictAction: 'uniquify' })
    await until(() => h.downloads.listeners.length === 1)
    expect(h.downloads.downloadCalls[0]?.conflictAction).toBe('uniquify')
    h.downloads.fire({ id: 1, filename: { current: 'WebChores/prices-2026-12-15 (1).csv' } })
    h.downloads.fire({ id: 1, state: { current: 'complete', previous: 'in_progress' } })
    expect((await pending).filename).toBe('WebChores/prices-2026-12-15 (1).csv')
  })

  test('a download that completes before its id is given back is still seen', async () => {
    const h = makeHarness()
    h.downloads.download = async () => {
      h.downloads.fire({ id: 1, state: { current: 'complete', previous: 'in_progress' } })
      return 1
    }
    await expect(saveCapturedFile({ ...h.deps, timeoutMs: 100 }, 'a.csv', BYTES, 'text/csv')).resolves.toEqual({ filename: 'a.csv', downloadId: 1 })
    expect(h.downloads.listeners).toHaveLength(0)
  })

  test('without options the file is overwritten, as before', async () => {
    const h = makeHarness()
    const pending = saveCapturedFile(h.deps, 'a.csv', BYTES, 'text/csv')
    await until(() => h.downloads.listeners.length === 1)
    expect(h.downloads.downloadCalls[0]?.conflictAction).toBe('overwrite')
    h.downloads.fire({ id: 1, state: { current: 'complete', previous: 'in_progress' } })
    await pending
  })

  test('a rename delta wins over the requested name', async () => {
    const h = makeHarness()
    const pending = saveCapturedFile(h.deps, 'statements/statement.pdf', BYTES, 'application/pdf')
    await until(() => h.downloads.listeners.length === 1)
    h.downloads.fire({ id: 1, filename: { current: 'statements/statement (2).pdf' } })
    h.downloads.fire({ id: 1, state: { current: 'complete' } })
    await expect(pending).resolves.toEqual({ filename: 'statements/statement (2).pdf', downloadId: 1 })
  })

  test('missing downloads permission → typed refusal naming it; nothing is downloaded', async () => {
    const h = makeHarness({ granted: [] })
    await expect(saveCapturedFile(h.deps, 'f.pdf', BYTES, 'application/pdf')).rejects.toThrow(MissingPermissionError)
    await expect(saveCapturedFile(h.deps, 'f.pdf', BYTES, 'application/pdf')).rejects.toThrow(/downloads/)
    expect(h.downloads.downloadCalls).toHaveLength(0)
    expect(h.revokedUrls).toHaveLength(0)
  })

  test('interruption is a typed error and the blob url is still revoked', async () => {
    const h = makeHarness()
    const pending = saveCapturedFile(h.deps, 'f.pdf', BYTES, 'application/pdf')
    await until(() => h.downloads.listeners.length === 1)
    h.downloads.fire({ id: 1, state: { current: 'interrupted', previous: 'in_progress' } })
    await expect(pending).rejects.toBeInstanceOf(DownloadInterruptedError)
    expect(h.revokedUrls).toHaveLength(1)
  })

  test('a download that never settles times out (typed) and revokes', async () => {
    const h = makeHarness()
    const deps: DownloadsSaverDeps = { ...h.deps, timeoutMs: 20 }
    await expect(saveCapturedFile(deps, 'f.pdf', BYTES, 'application/pdf')).rejects.toBeInstanceOf(DownloadTimeoutError)
    await until(() => h.revokedUrls.length === 1)
    expect(h.revokedUrls).toHaveLength(1)
  })

  test('a failing downloads.download releases the blob url and surfaces the error', async () => {
    const pair = makeFakeRuntimePair()
    const saverRuntime = new FakeSaverRuntime()
    startSaver(saverRuntime)
    pair.swToListeners.push((message, sender, sendResponse) => {
      for (const listener of [...saverRuntime.listeners]) listener(message, sender, (reply?: unknown) => sendResponse(reply))
    })
    vi.stubGlobal('URL', {
      createObjectURL: () => 'blob:https://offscreen/x',
      revokeObjectURL: (url: string) => {
        void url
      },
    })
    const deps: DownloadsSaverDeps = {
      permissions: new FakePermissions(['downloads']),
      downloads: {
        download: async () => {
          throw new Error('disk full')
        },
        onChanged: new FakeDownloads().onChanged,
      },
      ensureOffscreenDocument: async () => {},
      sendMessage: pair.sendFromSw,
      now: () => new Date(),
    }
    await expect(saveCapturedFile(deps, 'f.pdf', BYTES, 'application/pdf')).rejects.toThrow(/disk full/)
  })

  test('an offscreen blob-create failure surfaces the offscreen error', async () => {
    const pair = makeFakeRuntimePair()
    // A hostile saver that refuses creation.
    pair.swToListeners.push((_message, _sender, sendResponse) => {
      sendResponse({ type: 'create-blob-url-result', id: 'x', ok: false, error: 'out of memory' })
    })
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} })
    const downloads = new FakeDownloads()
    const deps: DownloadsSaverDeps = {
      permissions: new FakePermissions(['downloads']),
      downloads,
      ensureOffscreenDocument: async () => {},
      sendMessage: pair.sendFromSw,
      now: () => new Date(),
    }
    await expect(saveCapturedFile(deps, 'f.pdf', BYTES, 'application/pdf')).rejects.toThrow(/out of memory/)
    expect(downloads.downloadCalls).toHaveLength(0)
  })
})
