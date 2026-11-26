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
 */
export const DEFAULT_BACKEND_URL = 'https://backend.example.invalid'
