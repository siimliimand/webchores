/**
 * The offscreen document's main (task 4.10).
 *
 * Always: the file-saver bridge (blob URLs for captured download bytes,
 * design.md decision 11 — service workers cannot create them).
 *
 * Additive (task 2.9 of add-recorder): the masked-screenshot bridge — the
 * service worker cannot decode/redraw images, the offscreen page can. The
 * background sends `mask-screenshot` with the raw capture and the mask
 * rects; this page paints opaque black rects, downscales to ≤480px wide and
 * re-encodes JPEG quality 0.6, returning ONLY the masked data URL, so the
 * raw screenshot never reaches any storage key (design decision 6: masking
 * happens before storage).
 *
 * When the OFFSCREEN_HOST build flag is on (decision 5: service-worker host
 * first, offscreen document behind a flag), it additionally boots the
 * experimental runner host over the messaging bridge
 * (`host/offscreenBootstrap.ts`). The dynamic import sits behind the
 * compile-time define so the DEFAULT build dead-code-eliminates it and the
 * bootstrap never lands in any bundle.
 *
 * The entrypoint (`entrypoints/offscreen/main.ts`) passes the runtime slice;
 * this module stays importable from plain Node tests (the pure geometry
 * helper is unit-tested; the canvas path needs a browser page).
 */

import { isBackgroundToOffscreen } from '../lib/protocol'
import type { BackgroundToOffscreen } from '../lib/protocol'
import { startSaver, type SaverRuntime } from './saver'
import { startAttachmentStore } from './attachmentStore'

declare const OFFSCREEN_HOST: boolean

/** One opaque mask rectangle, in the ORIGINAL screenshot's pixel space. */
export interface MaskRect {
  x: number
  y: number
  width: number
  height: number
}

/** Masked screenshots are downscaled to at most this width (task 2.9). */
export const MASKED_SCREENSHOT_MAX_WIDTH = 480
/** JPEG quality of the masked re-encode. */
export const MASKED_SCREENSHOT_JPEG_QUALITY = 0.6

/**
 * Pure draw plan (Node-testable; the canvas call sites are browser-only):
 * the uniform scale (≤1 — never upscale), the target canvas size and the
 * rects in scaled space. Zero-size inputs degrade to a 1×1 canvas honestly.
 */
export function planScreenshotMask(
  naturalWidth: number,
  naturalHeight: number,
  rects: readonly MaskRect[],
): { scale: number; width: number; height: number; scaledRects: MaskRect[] } {
  const scale = naturalWidth > 0 ? Math.min(1, MASKED_SCREENSHOT_MAX_WIDTH / naturalWidth) : 1
  const scaledRects = rects.map((rect) => ({
    x: Math.round(rect.x * scale),
    y: Math.round(rect.y * scale),
    width: Math.max(1, Math.round(rect.width * scale)),
    height: Math.max(1, Math.round(rect.height * scale)),
  }))
  return {
    scale,
    width: Math.max(1, Math.round(naturalWidth * scale)),
    height: Math.max(1, Math.round(naturalHeight * scale)),
    scaledRects,
  }
}

/** Decodes a data URL into an `HTMLImageElement` (offscreen pages have DOM). */
function decodeImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('the screenshot image could not be decoded'))
    image.src = dataUrl
  })
}

/** Draws the capture, paints the mask rects opaque black, downscales, re-encodes. */
export async function maskScreenshot(dataUrl: string, rects: readonly MaskRect[]): Promise<string> {
  const image = await decodeImage(dataUrl)
  const plan = planScreenshotMask(image.naturalWidth, image.naturalHeight, rects)
  const canvas = document.createElement('canvas')
  canvas.width = plan.width
  canvas.height = plan.height
  const context = canvas.getContext('2d')
  if (context === null) throw new Error('a canvas 2D context is unavailable in this document')
  context.drawImage(image, 0, 0, plan.width, plan.height)
  context.fillStyle = '#000000'
  for (const rect of plan.scaledRects) context.fillRect(rect.x, rect.y, rect.width, rect.height)
  return canvas.toDataURL('image/jpeg', MASKED_SCREENSHOT_JPEG_QUALITY)
}

/**
 * Answers `mask-screenshot` requests (task 2.9). Separate listener from the
 * saver's: the saver replies synchronously, this one is async (`return true`
 * keeps the message channel open for the reply).
 */
export function startScreenshotMasker(runtime: SaverRuntime): () => void {
  const listener = (raw: unknown, _sender: unknown, sendResponse: (reply?: unknown) => void): boolean => {
    if (!isBackgroundToOffscreen(raw) || raw.type !== 'mask-screenshot') return false
    const request = raw as Extract<BackgroundToOffscreen, { type: 'mask-screenshot' }>
    void maskScreenshot(request.dataUrl, request.rects).then(
      (masked) => sendResponse({ type: 'mask-screenshot-result', ok: true, dataUrl: masked }),
      (error: unknown) => {
        sendResponse({
          type: 'mask-screenshot-result',
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      },
    )
    return true
  }
  runtime.onMessage.addListener(listener)
  return () => {
    const removable = runtime.onMessage as { removeListener?: (listener: unknown) => void }
    removable.removeListener?.(listener)
  }
}

export function runOffscreenMain(runtime: SaverRuntime): void {
  startSaver(runtime)
  // The masked-screenshot bridge (task 2.9 of add-recorder) — always on, like
  // the saver: masking happens before storage and needs a real page.
  startScreenshotMasker(runtime)
  // The attachment store (add-email-file-attachments task 3.1) — always on:
  // an attach-source step's bytes wait here (IndexedDB) until the backend
  // confirms the upload. Needs the page (IndexedDB), like the saver.
  startAttachmentStore(runtime)
  if (typeof OFFSCREEN_HOST !== 'undefined' && OFFSCREEN_HOST) {
    void import('../host/offscreenBootstrap').then(
      (module) => module.bootOffscreenHost(),
      (error: unknown) => {
        console.error('[bwa] offscreen host bootstrap failed', error)
      },
    )
  }
}
