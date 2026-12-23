/**
 * The adapter swap stub (tasks 4.6/4.7).
 *
 * The background constructs the Host with this until the chrome-backed
 * PageAdapter (task 4.7) lands — the swap point is the single
 * `createNullAdapter()` call in `entrypoints/background.ts`. Every call
 * throws `NOT_IMPLEMENTED`, so a run started while the real adapter is
 * missing fails LOUDLY as `failed-and-notified` naming the gap — never
 * silently. The capability flags are honest (plain events, observer waits,
 * no download hooks): the run is accepted and then fails at its first page
 * contact instead of being refused wholesale.
 */

import type { PageAdapter } from '@bwa/interpreter'
import { NotImplementedError } from '../lib/errors'

function refuse(what: string): never {
  throw new NotImplementedError(`PageAdapter.${what} — the chrome-backed adapter arrives with task 4.7`)
}

export function createNullAdapter(): PageAdapter {
  return {
    capabilities: { trustedEventsOnly: false, downloadHooks: false, observerWaits: true },
    downloads: null,
    // add-watch-workflows: the null adapter exposes NO seen-items store —
    // a watch workflow fails with SEEN_ITEMS_UNAVAILABLE (the same named
    // refusal shape as DOWNLOADS_UNAVAILABLE) instead of comparing nothing.
    seenItems: null,
    doneItems: null,
    async openPage() {
      refuse('openPage')
    },
    async currentSession() {
      refuse('currentSession')
    },
    async openTab() {
      refuse('openTab')
    },
    async switchTab() {
      refuse('switchTab')
    },
    async openAutomationWindow() {
      refuse('openAutomationWindow')
    },
    async windowStateFallback() {
      refuse('windowStateFallback')
    },
  }
}
