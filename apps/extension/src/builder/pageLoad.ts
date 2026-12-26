/**
 * Waits for the page a navigation leads to. While the new page is on its way
 * the OLD one still answers "ready", and a click made on it is lost when the
 * new page arrives. The tab says it is loading for as long as that lasts, so
 * an answer counts only once the tab has finished.
 */

export interface PageLoadDeps {
  /** The page status of the tab's frame: its address when ready, else null. */
  frameUrl: () => Promise<string | null>
  /** True while the browser says the tab is loading. */
  loading: () => Promise<boolean>
  wait: (ms: number) => Promise<void>
  now: () => number
}

export const LOAD_POLL_MS = 500
/** A page that never finishes loading (a hanging advert) is taken as it is after this long. */
export const LOAD_GRACE_MS = 12_000

/** The new page's address, or null when no frame answered in `timeoutMs`. */
export async function waitForLoadedPage(deps: PageLoadDeps, timeoutMs: number): Promise<string | null> {
  const start = deps.now()
  while (deps.now() - start < timeoutMs) {
    await deps.wait(LOAD_POLL_MS)
    if (deps.now() - start < LOAD_GRACE_MS && (await deps.loading())) continue
    const url = await deps.frameUrl()
    if (url !== null) return url
  }
  return null
}
