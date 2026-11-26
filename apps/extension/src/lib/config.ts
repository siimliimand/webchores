/**
 * Deployment configuration (task 8.3). A tiny module on purpose: the deploy
 * task (9.12) fills the real domain here; unit tests and e2e override the
 * value through the `backendUrl` setting (settings store) or the injected
 * fetch seam, never by editing this constant.
 */

/**
 * The backend base URL used when the user's settings name none. PLACEHOLDER
 * (RFC 2606 `.invalid`): no real domain ships in the source until the
 * deployment task lands.
 *
 * NOTE: this module IS bundled into the extension (the background imports
 * it), so it must never reference `process.*` — that is undefined in
 * browser contexts and crashes the service worker at startup. Build-time
 * constants (like the production web origin) live in wxt.config.ts, which
 * only ever runs in Node.
 */
export const DEFAULT_BACKEND_URL = 'https://backend.example.invalid'
