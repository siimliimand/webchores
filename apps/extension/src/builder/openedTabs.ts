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
   * The first tab created at or after `sinceMs` by `openerTabId` — or, when
   * the browser gave no opener (a `noopener` window), in the opener's window.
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
      for (const record of records) {
        if (record.at < sinceMs || record.tabId === opener.tabId) continue
        if (record.openerTabId === opener.tabId) return record.tabId
        if (record.openerTabId === undefined && opener.windowId !== undefined && record.windowId === opener.windowId) return record.tabId
      }
      return null
    },
  }
}
