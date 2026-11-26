// @vitest-environment jsdom
/**
 * MAIN-world blob catcher tests (task 7.2): the createObjectURL hook reports
 * every Blob URL's bytes (fetched in-page) as a CustomEvent with base64,
 * passes non-Blob objects through untouched, stays silent when the page
 * revokes before the fetch lands, and is idempotent on re-installation.
 */

import { describe, expect, test } from 'vitest'
import { BLOB_CAPTURE_EVENT, installBlobCatcher, type BlobCaptureDetail, type BlobUrlSlice, type FetchLike } from './blobCatch'

/** A URL slice standing in for the real URL namespace (jsdom has no createObjectURL). */
function fakeUrlSlice(): BlobUrlSlice & { created: number } {
  const slice = {
    created: 0,
    createObjectURL: (): string => {
      slice.created += 1
      return `blob:https://portal.example/${slice.created}`
    },
    revokeObjectURL: () => {},
  }
  return slice
}

function blobScope(body = 'csv,data\n1,2'): { scope: { url: BlobUrlSlice; fetch: FetchLike; target: EventTarget }; events: BlobCaptureDetail[] } {
  const events: BlobCaptureDetail[] = []
  const target = new EventTarget()
  // The catcher dispatches the detail as a JSON STRING (the MAIN→ISOLATED
  // world boundary only carries primitives reliably).
  target.addEventListener(BLOB_CAPTURE_EVENT, (event) => {
    const raw = (event as CustomEvent<unknown>).detail
    if (typeof raw === 'string') events.push(JSON.parse(raw) as BlobCaptureDetail)
  })
  const url = fakeUrlSlice()
  const scope = {
    url: url as BlobUrlSlice,
    // The in-page fetch of the blob URL: whatever bytes the test staged.
    fetch: (async () => new Response(body)) as FetchLike,
    target,
  }
  return { scope, events }
}

describe('installBlobCatcher', () => {
  test('a page-created Blob URL is fetched in-page and reported with its bytes', async () => {
    const { scope, events } = blobScope()
    installBlobCatcher(scope)
    const blob = new Blob(['csv,data\n1,2'], { type: 'text/csv' })
    const url = scope.url.createObjectURL(blob)
    expect(url).toBe('blob:https://portal.example/1')
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(events).toHaveLength(1)
    expect(events[0]?.mime).toBe('text/csv')
    expect(events[0]?.byteLength).toBe(12)
    expect(atob(events[0]?.bytesBase64 ?? '')).toBe('csv,data\n1,2')
    expect(events[0]?.url).toBe('blob:https://portal.example/1')
  })

  test('a blob without a type reports a generic octet-stream MIME', async () => {
    const { scope, events } = blobScope()
    installBlobCatcher(scope)
    scope.url.createObjectURL(new Blob([new Uint8Array([1, 2, 3])]))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(events[0]?.mime).toBe('application/octet-stream')
  })

  test('a revoked URL (the page cleaned up before the fetch landed) stays silent', async () => {
    const { scope, events } = blobScope()
    scope.fetch = async () => {
      throw new Error('net::ERR_FILE_NOT_FOUND') // the revoked blob URL fails the in-page fetch
    }
    installBlobCatcher(scope)
    scope.url.createObjectURL(new Blob(['x']))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(events).toHaveLength(0)
  })

  test('non-Blob objects pass through without a capture', async () => {
    const { scope, events } = blobScope()
    installBlobCatcher(scope)
    // A MediaSource-shaped stand-in: createObjectURL runs, no fetch happens.
    const mediaSource = { constructor: { name: 'MediaSource' } } as unknown as MediaSource
    scope.url.createObjectURL(mediaSource)
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(events).toHaveLength(0)
  })

  test('installation is idempotent and the uninstaller restores the original', async () => {
    const { scope, events } = blobScope()
    const uninstall = installBlobCatcher(scope)
    installBlobCatcher(scope) // a re-injected script: no double hook
    scope.url.createObjectURL(new Blob(['once']))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(events).toHaveLength(1) // hooked once, not twice
    events.length = 0

    uninstall()
    scope.url.createObjectURL(new Blob(['after uninstall']))
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(events).toHaveLength(0) // the original (unhooked) createObjectURL ran
  })
})
