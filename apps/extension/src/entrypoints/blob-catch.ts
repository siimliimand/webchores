/**
 * The MAIN-world blob catcher ENTRYPOINT (task 7.2).
 *
 * An unlisted script built to `blob-catch.js` and registered PROGRAMMATICALLY
 * with `world: 'MAIN'`, `runAt: 'document_start'` (same mechanism as the
 * in-page content script — `adapter/registerInpage.ts`, decision 9: nothing
 * is injected outside approved origins). Main-world scripts cannot use
 * `chrome.runtime`; they report through `window` CustomEvents, which the
 * isolated in-page script forwards (`content/inpage.ts`).
 */
import { defineUnlistedScript } from '#imports'
import { installBlobCatcher } from '../content/blobCatch'

export default defineUnlistedScript(() => {
  installBlobCatcher({
    url: URL,
    fetch: (input: string) => fetch(input),
    target: window,
  })
})
