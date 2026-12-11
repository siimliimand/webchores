/**
 * Deployment configuration (task 8.3). A tiny module on purpose: the deploy
 * task (9.12) fills the real domain here; unit tests and e2e override the
 * value through the `backendUrl` setting (settings store) or the injected
 * fetch seam, never by editing this constant.
 */

/**
 * The backend base URL used when the user's settings name none: the
 * PRODUCTION origin (`https://webchores.com` — one origin serves API + web,
 * decision 15). A BUILD can still override it: wxt.config.ts compiles
 * `BWA_DEFAULT_BACKEND_URL=… pnpm --filter @bwa/extension build` into the
 * `__BWA_DEFAULT_BACKEND_URL__` constant, which takes precedence over this
 * fallback when present (the seam for a future origin move — task 9.12's
 * deployment, decision 16's pairing user path).
 *
 * NOTE: this module IS bundled into the extension (the background imports
 * it), so it must never reference `process.*` — that is undefined in
 * browser contexts and crashes the service worker at startup. Build-time
 * constants (like the production web origin) live in wxt.config.ts, which
 * only ever runs in Node. The `typeof` guard is the same seam
 * lib/e2eGrant.ts uses for its define: vitest runs this file WITHOUT the
 * define, so unit tests, e2e and the manifest test see the compiled-in
 * fallback itself (`https://webchores.com`).
 */
declare const __BWA_DEFAULT_BACKEND_URL__: string | undefined

export const DEFAULT_BACKEND_URL =
  typeof __BWA_DEFAULT_BACKEND_URL__ !== 'undefined' ? __BWA_DEFAULT_BACKEND_URL__ : 'https://webchores.com'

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

/**
 * The WEB app's Billing page for the upgrade links (add-billing tasks
 * 4.1/4.2). Decision 15 of the deployment design: ONE origin serves the API
 * and the web app, so the billing page is DERIVED from the same
 * `resolveBackendUrl` resolution the fetches use — origin + `/billing`. No
 * second origin constant exists to drift apart; a deployment that ever
 * splits the two would add an explicit build-time constant here following
 * the `__BWA_DEFAULT_BACKEND_URL__` pattern. Null when the URL cannot be
 * parsed or is not http(s): the panel then renders the upgrade message
 * WITHOUT a link (honest absence — never a broken link).
 */
export function resolveWebBillingUrl(backendUrl: string | undefined): string | null {
  let url: URL
  try {
    url = new URL(resolveBackendUrl(backendUrl))
  } catch {
    return null
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}/billing` : null
}

/**
 * The WEB app's terms-of-service page (harden-for-public-launch tasks 2.2
 * + 4.2): the restricted-site warnings ("A site on the bundled list asks
 * you to check its terms") link here. Derived from the SAME
 * `resolveBackendUrl` resolution as the billing link (decision 15: one
 * origin serves API + web), so the two links can never disagree about the
 * origin; null (no link rendered) when the URL cannot be parsed or is not
 * http(s) — the production origin still resolves, matching the billing
 * link's behaviour.
 */
export function resolveWebTermsUrl(backendUrl: string | undefined): string | null {
  let url: URL
  try {
    url = new URL(resolveBackendUrl(backendUrl))
  } catch {
    return null
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}/legal/terms` : null
}

/**
 * The WEB app's subprocessor list (add-hosted-ai-drafting task 3.2): the
 * hosted route's first-use disclosure links here ("…to our AI vendor,
 * named as a subprocessor" — privacy-compliance spec). Derived from the
 * SAME `resolveBackendUrl` resolution as the billing and terms links
 * (decision 15: one origin serves API + web); null (no link rendered) when
 * the URL cannot be parsed or is not http(s).
 */
export function resolveWebSubprocessorsUrl(backendUrl: string | undefined): string | null {
  let url: URL
  try {
    url = new URL(resolveBackendUrl(backendUrl))
  } catch {
    return null
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}/legal/subprocessors` : null
}

/**
 * The MCP connector endpoint the "Draft in my chat" route tells the user to
 * paste into their chat app (add-chat-connector task 4.1: `BASE_URL +
 * '/mcp'`, read from config). Derived from the SAME `resolveBackendUrl`
 * resolution as the billing/terms/subprocessors links (decision 15: one
 * origin serves API + web), so the panel's setup steps can never point at a
 * different origin than the device actually talks to; null (no URL shown)
 * when the origin cannot be parsed or is not http(s).
 */
export function resolveConnectorMcpUrl(backendUrl: string | undefined): string | null {
  let url: URL
  try {
    url = new URL(resolveBackendUrl(backendUrl))
  } catch {
    return null
  }
  return url.protocol === 'https:' || url.protocol === 'http:' ? `${url.origin}/mcp` : null
}
