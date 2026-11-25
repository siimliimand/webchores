/**
 * The in-page content script ENTRYPOINT (task 4.7).
 *
 * WXT mechanism (documented choice): an UNLISTED script (`defineUnlistedScript`)
 * built to `inpage.js` at the output root and registered PROGRAMMATICALLY via
 * `chrome.scripting.registerContentScripts` from the background
 * (`adapter/registerInpage.ts`). A static `defineContentScript` entry would
 * pin a `matches` array into the manifest at build time, which contradicts
 * design decision 9 — site access is optional and per-origin, so nothing may
 * be injected outside origins the user approved in the approval click. WXT
 * 0.21 has no first-class "dynamic registration" mode for `defineContentScript`
 * (its `matches` always lands in the manifest), so the unlisted-script +
 * `registerContentScripts` path is the cleanest supported one and is exactly
 * what the Chrome API docs recommend for opt-in injection.
 */
import { browser, defineUnlistedScript } from '#imports'
import { startInpage } from '../content/inpage'

export default defineUnlistedScript(() => {
  void startInpage(browser.runtime)
})
