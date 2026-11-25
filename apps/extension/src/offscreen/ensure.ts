/**
 * `chrome.offscreen` document lifecycle (task 4.10).
 *
 * An extension may hold ONE offscreen document; creating a second throws, so
 * `ensureOffscreenDocument` checks `runtime.getContexts` first and tolerates
 * the create-race ("Only a single offscreen document may be created") from a
 * concurrent caller. Touches `chrome.*` lazily inside the call so importing
 * this module in Node (unit tests inject fakes) stays safe — the same
 * pattern as `lib/storage.ts`.
 *
 * The page itself is the WXT unlisted HTML entrypoint
 * `src/entrypoints/offscreen/index.html` → `offscreen.html` at the output
 * root; it runs `offscreen/offscreenMain.ts` (the blob saver, plus the
 * bridged runner host when the OFFSCREEN_HOST build flag is on).
 */

/** Narrow local shim of the chrome slices ensure() uses (typed locally). */
interface ChromeShim {
  runtime: {
    getURL(path: string): string
    getContexts(filter: { contextTypes: string[] }): Promise<Array<{ contextType?: string }>>
  }
  offscreen: {
    createDocument(parameters: { reasons: string[]; url: string; justification: string }): Promise<void>
  }
}

export interface OffscreenEnsureDeps {
  chrome: ChromeShim
  /** The bundled page path relative to the extension root. */
  documentPath?: string
}

export const OFFSCREEN_JUSTIFICATION = 'Create blob URLs for captured download bytes and save files'

export function ensureOffscreenDocument(deps: OffscreenEnsureDeps): Promise<void> {
  const path = deps.documentPath ?? 'offscreen.html'
  return ensureWithChrome(deps.chrome, path)
}

async function ensureWithChrome(chrome: ChromeShim, path: string): Promise<void> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
  if (contexts.some((context) => context.contextType === 'OFFSCREEN_DOCUMENT')) return
  try {
    await chrome.offscreen.createDocument({
      // The honest Reason member: the offscreen page's job is Blob handling
      // (URL.createObjectURL for captured download bytes).
      reasons: ['BLOBS'],
      url: chrome.runtime.getURL(path),
      justification: OFFSCREEN_JUSTIFICATION,
    })
  } catch (error) {
    if (isSingleDocumentRace(error)) return // a concurrent caller won the race
    throw error
  }
}

function isSingleDocumentRace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /single offscreen document/i.test(message)
}
