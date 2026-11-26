/**
 * The MAIN-world blob catcher (task 7.2, design.md decision 11).
 *
 * Pages that build files in script create a `Blob` and hand it to
 * `URL.createObjectURL`; the extension's isolated worlds never see that
 * object. This script runs IN THE PAGE'S MAIN WORLD (registered per approved
 * origin with `world: 'MAIN'`, `runAt: 'document_start'` — see
 * `adapter/registerInpage.ts`), wraps `URL.createObjectURL` at load time and,
 * for every Blob URL the page creates, fetches the blob INSIDE the page
 * (same origin — `blob:` URLs are fetchable exactly in their creating
 * context) into base64 and reports it on `window` as a CustomEvent.
 *
 * The main world cannot call `chrome.runtime`, so the ISOLATED content
 * script listens for the event and forwards captures to the background over
 * the ordinary messaging channel (`content/inpage.ts`).
 *
 * Race window (documented, honest): the hook loads at document_start, so it
 * misses blobs created BEFORE it loaded (a late registration after a
 * navigation) and captures fail when the page revokes the URL before the
 * in-page fetch lands (the fixture revokes after 1s — the fetch starts on
 * the next microtask). Both surfaces as "blob-catch never fired", and the
 * watch method — armed together with the catcher — reports the download
 * anyway. The catcher is an optimization hint, never the only net.
 *
 * Framework-free and chrome-free so it is testable in jsdom (the injected
 * scope object carries a fake URL slice).
 */

/** The slice of `URL` the catcher wraps (injected for tests). */
export interface BlobUrlSlice {
  createObjectURL(obj: Blob | MediaSource): string
  revokeObjectURL(url: string): void
}

/** What a capture reports on `window` (the isolated script's contract). */
export interface BlobCaptureDetail {
  url: string
  mime: string
  bytesBase64: string
  byteLength: number
}

/** The window event the catcher dispatches (the isolated script listens). */
export const BLOB_CAPTURE_EVENT = 'bwa-blob-captured'

export interface BlobCatchScope {
  url: BlobUrlSlice
  fetch: FetchLike
  /** Event target to dispatch on (the real `window`). */
  target: EventTarget
  /** Fetch like the page's own (same origin, credentials irrelevant for blob: URLs). */
}

export type FetchLike = (input: string) => Promise<Pick<Response, 'arrayBuffer' | 'ok' | 'status'>>

const INSTALLED_MARKER = '__bwaBlobCatchInstalled'

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk))
  }
  return btoa(binary)
}

/**
 * Installs the createObjectURL hook. Idempotent: a second installation (a
 * re-injected script) is a no-op returning a noop uninstaller. Returns the
 * uninstall function (restores the original createObjectURL; in-flight
 * captures are unaffected).
 */
export function installBlobCatcher(scope: BlobCatchScope): () => void {
  const holder = scope.url as BlobUrlSlice & { [INSTALLED_MARKER]?: boolean }
  if (holder[INSTALLED_MARKER] === true) return () => {}
  holder[INSTALLED_MARKER] = true

  const original = scope.url.createObjectURL.bind(scope.url)
  const wrapped = (obj: Blob | MediaSource): string => {
    const url = original(obj)
    if (typeof Blob === 'function' && obj instanceof Blob) {
      void captureBlob(scope, url, obj)
    }
    return url
  }
  scope.url.createObjectURL = wrapped as BlobUrlSlice['createObjectURL']

  return () => {
    scope.url.createObjectURL = original
    delete holder[INSTALLED_MARKER]
  }
}

/** Fetch the blob URL in-page and report the bytes; failures are swallowed (the watch method covers). */
async function captureBlob(scope: BlobCatchScope, url: string, blob: Blob): Promise<void> {
  try {
    const response = await scope.fetch(url)
    if (!response.ok) return
    const bytes = new Uint8Array(await response.arrayBuffer())
    const detail: BlobCaptureDetail = {
      url,
      mime: blob.type !== '' ? blob.type : 'application/octet-stream',
      bytesBase64: bytesToBase64(bytes),
      byteLength: bytes.length,
    }
    // The detail rides as a JSON STRING: CustomEvent detail objects do not
    // cross the MAIN→ISOLATED world boundary (the isolated listener would
    // see undefined), strings do.
    scope.target.dispatchEvent(new CustomEvent<string>(BLOB_CAPTURE_EVENT, { detail: JSON.stringify(detail) }))
  } catch {
    // Revoked before the fetch landed, or the capture failed for any other
    // reason: the catch method stays silent; the armed watch method reports
    // the download. Nothing to clean up here.
  }
}
