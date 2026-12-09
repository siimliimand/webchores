/**
 * The offscreen-side half of the file-saver bridge (task 4.10, design.md
 * decision 11): service workers cannot call `URL.createObjectURL`, an
 * offscreen document can. `startSaver` answers the background's
 * `BackgroundToOffscreen` requests:
 *
 * - `create-blob-url` — base64 bytes → Blob → object URL (held for the
 *   background to hand to `chrome.downloads.download`).
 * - `revoke-blob-url` — release a URL the saver created.
 *
 * The background half (`adapter/downloadsSaver.ts`) owns the download and
 * the permission check; this side never sees the filesystem.
 */

import { isBackgroundToOffscreen } from '../lib/protocol'

/** The `chrome.runtime` slice the saver listens on (injected for tests). */
export interface SaverRuntime {
  onMessage: {
    addListener(
      listener: (message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void,
    ): void
  }
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export function startSaver(runtime: SaverRuntime): () => void {
  const listener = (raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    if (!isBackgroundToOffscreen(raw)) return false
    if (raw.type === 'create-blob-url') {
      try {
        const bytes = base64ToBytes(raw.bytes)
        const url = URL.createObjectURL(new Blob([bytes.buffer as ArrayBuffer], { type: raw.mime }))
        sendResponse({ type: 'create-blob-url-result', id: raw.id, ok: true, url })
      } catch (error) {
        sendResponse({
          type: 'create-blob-url-result',
          id: raw.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      return false
    }
    // revoke-blob-url (explicit narrow: the background→offscreen union also
    // carries the recorder's mask-screenshot request, which is not ours).
    if (raw.type === 'revoke-blob-url') {
      try {
        URL.revokeObjectURL(raw.url)
        sendResponse({ type: 'revoke-blob-url-result', ok: true })
      } catch (error) {
        sendResponse({
          type: 'revoke-blob-url-result',
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return false
  }

  runtime.onMessage.addListener(listener)
  return () => {
    const removable = runtime.onMessage as { removeListener?: (listener: unknown) => void }
    removable.removeListener?.(listener)
  }
}
