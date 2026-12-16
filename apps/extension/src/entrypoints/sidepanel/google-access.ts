/** The panel's real hold on Google: extension APIs, never reached by tests (they pass their own). */
import { DEFAULT_BACKEND_URL } from '../../lib/config'
import type { IdentityDep } from '../../google/auth'
import type { GooglePanelDeps } from '../../google/panel'

declare const GOOGLE_ENABLED: boolean

/** True in a build with a Google client id; without it no Google choice is shown anywhere. */
export const googleEnabled = (): boolean => typeof GOOGLE_ENABLED !== 'undefined' && GOOGLE_ENABLED

export function realGoogleDeps(): GooglePanelDeps {
  return {
    identity: browser.identity as unknown as IdentityDep,
    fetch: (input, init) => fetch(input, init),
    extensionId: browser.runtime.id,
    webOrigin: new URL(DEFAULT_BACKEND_URL).origin,
    openTab: async (url) => {
      await browser.tabs.create({ url })
    },
    now: () => Date.now(),
  }
}
