/**
 * The tabs the browser opened lately (guided builder: following a tab a
 * click opened). Some pages open the tab only after asking their server for
 * the address — an invoice link made per click — which can take longer than
 * the run's own short watch. The background records every created tab here
 * (from `tabs.onCreated`, registered at startup) so the session can still
 * find such a late tab while the user looks at the step's result.
 */

export interface CreatedTabRecord {
  tabId: number
  /** The tab that opened it, when the browser knows. */
  openerTabId?: number
  windowId?: number
  /** Epoch ms the tab was created. */
  at: number
}

/** How long a record is kept (ms) — only recent tabs can belong to a step. */
export const CREATED_TAB_TTL_MS = 10 * 60_000

export interface CreatedTabRegistry {
  record(created: { id?: number; openerTabId?: number; windowId?: number }, at?: number): void
  /**
   * The tab created at or after `sinceMs` that most likely belongs to the
   * opener's step: one naming it as opener, else in its window, else any.
   */
  find(opener: { tabId: number; windowId?: number }, sinceMs: number): number | null
}

export function createTabRegistry(now: () => number = Date.now): CreatedTabRegistry {
  const records: CreatedTabRecord[] = []
  return {
    record(created, at = now()) {
      if (typeof created.id !== 'number') return
      const cutoff = at - CREATED_TAB_TTL_MS
      while (records.length > 0 && (records[0]?.at ?? at) < cutoff) records.shift()
      records.push({
        tabId: created.id,
        ...(typeof created.openerTabId === 'number' ? { openerTabId: created.openerTabId } : {}),
        ...(typeof created.windowId === 'number' ? { windowId: created.windowId } : {}),
        at,
      })
    },
    find(opener, sinceMs) {
      // Chrome's openerTabId is not the page that opened the tab: it names
      // the tab that was ACTIVE then (measured in a real browser — a page in
      // a background tab gets another tab as the opener). So the opener only
      // ranks: a tab it names wins, else the first tab created since the step
      // in the same window, else in any window (window.open with size
      // features makes a popup window).
      const fresh = records.filter((record) => record.at >= sinceMs && record.tabId !== opener.tabId)
      const byOpener = fresh.find((record) => record.openerTabId === opener.tabId)
      if (byOpener !== undefined) return byOpener.tabId
      const sameWindow = opener.windowId !== undefined ? fresh.find((record) => record.windowId === opener.windowId) : undefined
      if (sameWindow !== undefined) return sameWindow.tabId
      return fresh[0]?.tabId ?? null
    },
  }
}
