/**
 * The app's hand-rolled router (no react-router — the app is small and the
 * routing surface is pinned by this task). Pure module: `parseRoute` turns
 * `location.pathname` + `location.search` into a discriminated route object,
 * so every branch is pin-able in plain-Node vitest (same pattern as
 * lib/bringForward.ts).
 *
 * Routes are real paths (no hash routing) because the deploy wave serves the
 * dist with an SPA fallback and the sign-in emails link to real paths.
 */

export type Route =
  /** `/` — workflow list + devices summary. */
  | { kind: 'dashboard' }
  | { kind: 'signin' }
  /** `/account-deleted` — post-deletion confirmation; public (no session left). */
  | { kind: 'account-deleted' }
  /** `/legal/privacy` — the published privacy policy (public). */
  | { kind: 'legal-privacy' }
  /** `/legal/subprocessors` — the published subprocessor list (public). */
  | { kind: 'legal-subprocessors' }
  /** `/legal/terms` — the published terms of service (public). */
  | { kind: 'legal-terms' }
  | { kind: 'signup' }
  /** `/verify-email` — landing for the verification link's token. */
  | { kind: 'verify-email'; token: string | null }
  /** `/reset-password` — request form; with a token, the set-new-password form. */
  | { kind: 'reset-password'; token: string | null }
  /** `/totp` — two-factor enrolment / disable. */
  | { kind: 'totp' }
  /** `/pairing` — issue a pairing code for the extension. */
  | { kind: 'pairing' }
  /** `/devices` — paired devices + remove. */
  | { kind: 'devices' }
  /** `/settings` — account settings (offline-alert threshold). */
  | { kind: 'settings' }
  /**
   * `/connector/consent` — the chat connector's OAuth consent page
   * (add-chat-connector task 3.1). `oauthQuery` is the FULL signed authorize
   * query the @better-auth/mcp plugin appended, VERBATIM and without the
   * leading '?': the consent POST sends it straight back and the backend
   * verifies its signature over exactly those bytes.
   */
  | { kind: 'connector-consent'; oauthQuery: string }
  /**
   * `/billing` — plan, upgrade (provider-hosted checkout) and the provider
   * portal. `checkoutReturned` is true for the backend's checkout success
   * URL (`?checkout=returned`): the page then shows ONLY a processing
   * state — a return never changes the plan; the provider's webhook is the
   * only source of subscription state.
   */
  | { kind: 'billing'; checkoutReturned: boolean }
  /** `/workflows/:id` — run history of one workflow. */
  | { kind: 'workflow-runs'; workflowId: string }
  /** `/runs/:id` — one run with its step log. */
  | { kind: 'run-detail'; runId: string }
  /** `/google-file` — the page that shows Google's file picker (add-condition-paths-tabs-and-google-files 6.2); public, works without an account. */
  | { kind: 'google-file' }
  /** `/connect` — connects the extension that opened it, with no typed code (add-ai-led-building 2.3); public, signs in by itself. */
  | { kind: 'connect' }
  /** `/bring-forward` — the email landing page; public, unchanged. */
  | { kind: 'bring-forward' }
  | { kind: 'not-found' }

/** Route kinds that require a signed-in session (the session gate in App). */
const PROTECTED_KINDS: ReadonlySet<Route['kind']> = new Set([
  'dashboard',
  'totp',
  'pairing',
  'devices',
  'settings',
  'billing',
  'workflow-runs',
  'run-detail',
  // add-chat-connector 3.1: the plugin only sends signed-in users here; when
  // the session has meanwhile expired the gate's normal /signin redirect is
  // the expected behaviour (contract 1: the redirect chain resumes).
  'connector-consent',
])

export function isProtectedRoute(route: Route): boolean {
  return PROTECTED_KINDS.has(route.kind)
}

/** Blank query values count as absent (same rule as bringForward.ts). */
function readQuery(search: string, name: string): string | null {
  const value = new URLSearchParams(search).get(name)?.trim() ?? ''
  return value === '' ? null : value
}

/** Drops ONE trailing slash ('/devices/' → '/devices'; '/' stays '/'). */
function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.slice(0, -1)
  return pathname
}

/**
 * Parses the browser's location into a route. Unknown paths are an honest
 * `not-found`; empty segment ids (`/workflows/`) are not-found too.
 */
export function parseRoute(pathname: string, search: string): Route {
  const path = normalizePathname(pathname)
  switch (path) {
    case '/':
      return { kind: 'dashboard' }
    case '/signin':
      return { kind: 'signin' }
    case '/account-deleted':
      return { kind: 'account-deleted' }
    case '/legal/privacy':
      return { kind: 'legal-privacy' }
    case '/legal/subprocessors':
      return { kind: 'legal-subprocessors' }
    case '/legal/terms':
      return { kind: 'legal-terms' }
    case '/signup':
      return { kind: 'signup' }
    case '/verify-email':
      return { kind: 'verify-email', token: readQuery(search, 'token') }
    case '/reset-password':
      return { kind: 'reset-password', token: readQuery(search, 'token') }
    case '/totp':
      return { kind: 'totp' }
    case '/pairing':
      return { kind: 'pairing' }
    case '/devices':
      return { kind: 'devices' }
    case '/settings':
      return { kind: 'settings' }
    case '/connector/consent':
      // The raw search, leading '?' dropped, byte-for-byte otherwise — the
      // consent POST must carry it verbatim (see the Route type above).
      return { kind: 'connector-consent', oauthQuery: search.startsWith('?') ? search.slice(1) : search }
    case '/billing':
      // The backend's checkout success URL is `/billing?checkout=returned`;
      // blank or any other value counts as absent (same rule as the tokens).
      return { kind: 'billing', checkoutReturned: readQuery(search, 'checkout') === 'returned' }
    case '/bring-forward':
      return { kind: 'bring-forward' }
    case '/google-file':
      return { kind: 'google-file' }
    case '/connect':
      return { kind: 'connect' }
  }
  const workflowMatch = /^\/workflows\/([^/]+)$/.exec(path)
  if (workflowMatch !== null) return { kind: 'workflow-runs', workflowId: decodeURIComponent(workflowMatch[1]!) }
  const runMatch = /^\/runs\/([^/]+)$/.exec(path)
  if (runMatch !== null) return { kind: 'run-detail', runId: decodeURIComponent(runMatch[1]!) }
  return { kind: 'not-found' }
}

/** Link builders — one place so the route contract and links move together. */
export const href = {
  dashboard: '/',
  signin: '/signin',
  accountDeleted: '/account-deleted',
  legalPrivacy: '/legal/privacy',
  legalSubprocessors: '/legal/subprocessors',
  legalTerms: '/legal/terms',
  signup: '/signup',
  verifyEmail: '/verify-email',
  resetPassword: '/reset-password',
  totp: '/totp',
  pairing: '/pairing',
  devices: '/devices',
  settings: '/settings',
  /** add-chat-connector 3.1 — NOT in the nav; reached only from the OAuth flow. */
  connectorConsent: '/connector/consent',
  billing: '/billing',
  bringForward: '/bring-forward',
  workflowRuns: (workflowId: string): string => `/workflows/${encodeURIComponent(workflowId)}`,
  runDetail: (runId: string): string => `/runs/${encodeURIComponent(runId)}`,
}
