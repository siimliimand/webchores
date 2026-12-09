/**
 * Deployment configuration (task 8.3). A tiny module on purpose: the deploy
 * task (9.12) fills the real domain here; unit tests and e2e override the
 * value through the `backendUrl` setting (settings store) or the injected
 * fetch seam, never by editing this constant.
 */

/**
 * The backend base URL used when the user's settings name none. PLACEHOLDER
 * (RFC 2606 `.invalid`) unless the BUILD injected the deployment origin:
 * wxt.config.ts compiles `BWA_DEFAULT_BACKEND_URL=… pnpm --filter
 * @bwa/extension build` into the `__BWA_DEFAULT_BACKEND_URL__` constant (a
 * store install with no `backendUrl` setting could never pair against the
 * placeholder — task 9.12's deployment, decision 16's pairing user path).
 *
 * NOTE: this module IS bundled into the extension (the background imports
 * it), so it must never reference `process.*` — that is undefined in
 * browser contexts and crashes the service worker at startup. Build-time
 * constants (like the production web origin) live in wxt.config.ts, which
 * only ever runs in Node. The `typeof` guard is the same seam
 * lib/e2eGrant.ts uses for its define: vitest runs this file WITHOUT the
 * define, so the fallback keeps the placeholder and unit tests, e2e and
 * the manifest test see exactly the old value.
 */
declare const __BWA_DEFAULT_BACKEND_URL__: string | undefined

export const DEFAULT_BACKEND_URL =
  typeof __BWA_DEFAULT_BACKEND_URL__ !== 'undefined' ? __BWA_DEFAULT_BACKEND_URL__ : 'https://backend.example.invalid'

/**
 * The ONE `settings.backendUrl ?? DEFAULT_BACKEND_URL` resolution (task
 * 9.12): the service worker's backend client and the panel's host-permission
 * ask (`effectiveBackendOrigin` in account-logic.ts) cut the override
 * precedence from the same expression, so a settings override can never
 * point the permission grant at a different origin than the fetch uses.
 */
export function resolveBackendUrl(backendUrl: string | undefined): string {
  return backendUrl ?? DEFAULT_BACKEND_URL
}
