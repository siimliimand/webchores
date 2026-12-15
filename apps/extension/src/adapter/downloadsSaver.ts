/**
 * The file saver's background half (task 4.10, design.md decision 11).
 *
 * Captured download bytes reach the user's Downloads folder under a chosen
 * name ONLY through `chrome.downloads`, and blob URLs exist only in the
 * offscreen document — so saving is a small pipeline:
 *
 *   permission check → ensure offscreen → create blob url (bridge)
 *   → downloads.download({conflictAction:'overwrite'})
 *   → wait for downloads.onChanged completion → revoke blob url
 *
 * The optional `downloads` permission is checked with `permissions.contains`
 * — NEVER requested here (requests happen only in the approval click,
 * decision 8); a scheduled run without the grant fails with a typed error
 * naming `downloads`. The download STEP executors that call this land with
 * task group 7; this module is the plumbing plus its unit tests.
 */

import type { PermissionsDep } from '../host/types'
import { isOffscreenToBackground } from '../lib/protocol'

/** Typed refusal when the optional permission is absent (naming it). */
export class MissingPermissionError extends Error {
  readonly code = 'permission-missing' as const
  constructor(readonly permission: string) {
    super(`The optional "${permission}" permission is not granted; the file cannot be saved. Approve the workflow again to request it.`)
    this.name = 'MissingPermissionError'
  }
}

/** Typed outcome when Chrome reports the download interrupted. */
export class DownloadInterruptedError extends Error {
  readonly code = 'download-interrupted' as const
  constructor(readonly downloadId: number, readonly chromeError?: string) {
    super(`Download ${downloadId} was interrupted${chromeError !== undefined ? ` (${chromeError})` : ''} before it completed.`)
    this.name = 'DownloadInterruptedError'
  }
}

/** Typed outcome when the download neither completed nor interrupted in time. */
export class DownloadTimeoutError extends Error {
  readonly code = 'download-timeout' as const
  constructor(readonly downloadId: number, ms: number) {
    super(`Download ${downloadId} did not settle within ${ms}ms.`)
    this.name = 'DownloadTimeoutError'
  }
}

/** The `chrome.downloads` slice the saver uses (injected for tests). */
export interface DownloadsDep {
  download(options: { url: string; filename?: string; conflictAction?: 'uniquify' | 'overwrite' | 'prompt' }): Promise<number>
  onChanged: {
    addListener(listener: (delta: DownloadChangeDelta) => void): void
    removeListener(listener: (delta: DownloadChangeDelta) => void): void
  }
}

export interface DownloadChangeDelta {
  id: number
  state?: { current?: string; previous?: string }
  filename?: { current?: string }
}

export interface DownloadsSaverDeps {
  permissions: PermissionsDep
  downloads: DownloadsDep
  /** `ensureOffscreenDocument` (own module; injected so tests need no chrome). */
  ensureOffscreenDocument(): Promise<void>
  /** `runtime.sendMessage` to the offscreen page (create/revoke blob urls). */
  sendMessage(message: unknown): Promise<unknown>
  now(): Date
  /** Budget for the onChanged wait (default 60s). */
  timeoutMs?: number
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

function blobCounter(now: Date): string {
  return `blob-${now.getTime()}-${Math.floor(Math.random() * 1e6)}`
}

export interface SavedFile {
  /** The final filename as Chrome reports it in onChanged (or the requested one). */
  filename: string
  downloadId: number
}

/**
 * Saves captured bytes under `name` (a Downloads-relative path) via the
 * offscreen blob bridge. Returns the final filename.
 */
export async function saveCapturedFile(
  deps: DownloadsSaverDeps,
  name: string,
  bytes: Uint8Array,
  mime: string,
  options: { conflictAction?: 'overwrite' | 'uniquify' } = {},
): Promise<SavedFile> {
  // 1. Permission gate — check only, never prompt (decision 8).
  if (!(await deps.permissions.contains({ permissions: ['downloads'] }))) {
    throw new MissingPermissionError('downloads')
  }

  // 2. The blob URL must be created in the offscreen document.
  await deps.ensureOffscreenDocument()
  const blobId = blobCounter(deps.now())
  const createReply = await deps.sendMessage({ type: 'create-blob-url', id: blobId, bytes: bytesToBase64(bytes), mime })
  if (!isOffscreenToBackground(createReply) || createReply.type !== 'create-blob-url-result' || !createReply.ok || createReply.url === undefined) {
    const message = isOffscreenToBackground(createReply) && createReply.type === 'create-blob-url-result' ? createReply.error : 'no reply from the offscreen document'
    throw new Error(`The offscreen document could not create the blob URL: ${message ?? 'unknown error'}`)
  }
  const blobUrl = createReply.url

  // 3. Download it into place. Overwrite keeps re-runs deterministic and lets a
  // growing collection file be replaced (add-workflow-memory); a per-run file
  // asks for `uniquify` so a second run on one day never replaces the first.
  let downloadId: number
  try {
    downloadId = await deps.downloads.download({ url: blobUrl, filename: name, conflictAction: options.conflictAction ?? 'overwrite' })
  } catch (error) {
    void revoke(deps, blobUrl)
    throw error
  }

  // 4. Wait for completion; 5. release the blob URL either way.
  try {
    const filename = await waitForSettle(deps, downloadId, name)
    return { filename, downloadId }
  } finally {
    void revoke(deps, blobUrl)
  }
}

async function revoke(deps: DownloadsSaverDeps, url: string): Promise<void> {
  try {
    await deps.sendMessage({ type: 'revoke-blob-url', url })
  } catch {
    // A leaked URL dies with the offscreen document; saving already succeeded.
  }
}

async function waitForSettle(deps: DownloadsSaverDeps, downloadId: number, requestedName: string): Promise<string> {
  const timeoutMs = deps.timeoutMs ?? 60_000
  return new Promise<string>((resolve, reject) => {
    let finalName = requestedName
    const listener = (delta: DownloadChangeDelta): void => {
      if (delta.id !== downloadId) return
      const renamed = delta.filename?.current
      if (renamed !== undefined && renamed !== '') finalName = renamed
      const state = delta.state?.current
      if (state === 'complete') {
        cleanup()
        resolve(finalName)
      } else if (state === 'interrupted') {
        cleanup()
        reject(new DownloadInterruptedError(downloadId))
      }
    }
    const cleanup = (): void => {
      // `timer` is initialised below before any cleanup can run (events and
      // the deadline are both asynchronous from here).
      globalThis.clearTimeout(timer)
      deps.downloads.onChanged.removeListener(listener)
    }
    deps.downloads.onChanged.addListener(listener)
    const timer = globalThis.setTimeout(() => {
      cleanup()
      reject(new DownloadTimeoutError(downloadId, timeoutMs))
    }, timeoutMs)
  })
}
