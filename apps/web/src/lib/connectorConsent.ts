/**
 * Pure logic for the chat connector's web surface (add-chat-connector task
 * 3.1): parsing the signed authorize query the consent page receives, the
 * can/cannot copy the privacy-compliance spec pins ("a signed-in consent
 * that lists what the connector can do"), the consent POST body, and the
 * Settings "Connected chat apps" copy/formatting. No react, no DOM —
 * plain-Node vitest drives every branch (same split as dataRights.ts and
 * billingPage.ts).
 *
 * Backend contract (apps/backend, pinned in tests/connector-oauth.test.ts):
 * the @better-auth/mcp plugin redirects an AUTHENTICATED user from
 * /api/auth/oauth2/authorize to /connector/consent?<the full signed
 * authorize query> (client_id, client_name?, redirect_uri, state,
 * code_challenge, scope, resource, … plus the plugin's exp/iat/sig extras).
 * Approval POSTs /api/auth/oauth2/consent { accept, oauth_query } —
 * oauth_query is THE CONSENT URL'S QUERY STRING VERBATIM — and answers 200
 * `{ redirect: true, url }` where url is the chat vendor's callback
 * (code/state/iss on accept, error=access_denied on deny).
 */

import { ApiError, type ConnectorAppSummary, type ConnectorVendor } from './api'
import { relativeTime } from './time'

/* ------------------------------------------------------------------ */
/* The consent page (privacy-compliance spec: consented + revocable)   */
/* ------------------------------------------------------------------ */

/**
 * WHAT IT CAN DO (teaching-loop spec: the connector offers ONLY listing and
 * reading the account's shared recordings, reading the drafting guide, and
 * submitting a draft — no tool can approve, schedule, run, or read results).
 * Plain, honest sentences; pinned exactly so the tests hold the copy.
 */
export const CONSENT_CAN_DO: readonly string[] = [
  'See the recordings you explicitly shared from the extension.',
  'Read the workflow drafting guide.',
  'Send a drafted workflow to your computer as a draft — for your approval.',
]

/**
 * WHAT IT CANNOT DO (design decision 3: tools are thin and account-scoped;
 * "a stolen connector token cannot make anything run").
 */
export const CONSENT_CANNOT_DO: readonly string[] = [
  'Approve or change anything.',
  'Run or schedule workflows.',
  'Read your run results, files, credentials, or anything else in your account.',
]

/** The retention sentence (privacy spec "Shared recordings are short-lived"). */
export const CONSENT_RETENTION_SENTENCE =
  'Shared recordings are deleted when your draft arrives (within an hour), when you delete the share, or after 30 days.'

/** Missing/corrupt query params: the one plain sentence, never a guess. */
export const CONSENT_INVALID_MESSAGE = 'This consent link is no longer valid — start again from your chat app.'

/** The app name when the authorize query carries no usable client_name (RFC 7591 makes it optional). */
export const CONSENT_FALLBACK_APP_NAME = 'this chat app'

/** What the consent page needs to render the decision honestly. */
export interface ConsentQueryView {
  clientId: string
  /** client_name from the query, else CONSENT_FALLBACK_APP_NAME. */
  clientName: string
  /** Hostname of redirect_uri — the consent screen shows where the user is sent back (decision-log 018). */
  callbackHost: string
  state: string
  /** The requested scopes, when the query carries them (shown as a plain line). */
  scope: string | null
}

/**
 * Parses the consent URL's query string into the display view. Strict on the
 * parameters a meaningful consent cannot lack (client_id, a redirect_uri
 * that parses to a host, state, code_challenge — PKCE S256 is mandatory per
 * design decision 2), tolerant of everything else: extra plugin params
 * (exp/iat/sig, resource, response_type, …) pass through untouched, and a
 * blank client_name falls back to CONSENT_FALLBACK_APP_NAME rather than
 * failing. Anything unusable → null (the page shows CONSENT_INVALID_MESSAGE).
 */
export function parseConsentQuery(oauthQuery: string): ConsentQueryView | null {
  const params = new URLSearchParams(oauthQuery)
  const clientId = (params.get('client_id') ?? '').trim()
  const redirectUri = (params.get('redirect_uri') ?? '').trim()
  const state = (params.get('state') ?? '').trim()
  const codeChallenge = (params.get('code_challenge') ?? '').trim()
  if (clientId === '' || state === '' || codeChallenge === '') return null
  let callbackHost: string
  try {
    // hostname (no port): Claude Code's loopback redirect carries an
    // ephemeral port, and the allowlist matches it port-agnostically (RFC 8252).
    callbackHost = new URL(redirectUri).hostname
  } catch {
    return null
  }
  if (callbackHost === '') return null
  const clientName = (params.get('client_name') ?? '').trim()
  const scope = (params.get('scope') ?? '').trim()
  return {
    clientId,
    clientName: clientName === '' ? CONSENT_FALLBACK_APP_NAME : clientName,
    callbackHost,
    state,
    scope: scope === '' ? null : scope,
  }
}

/* ------------------------------------------------------------------ */
/* The vendor named by the callback (add-chatgpt-connector tasks 2.4/3.1,
   privacy-compliance spec: "The consent screen names the vendor from its
   callback")                                                     */
/* ------------------------------------------------------------------ */

/** Display names for the allowlisted chat vendors (the CONSENT LEAD). */
export const CONSENT_VENDOR_NAMES: Record<ConnectorVendor, string> = {
  claude: 'Claude',
  chatgpt: 'ChatGPT',
}

/**
 * The name the consent screen (and the Settings list) LEADS with: the
 * vendor from the verified callback when the backend lookup named one,
 * otherwise the neutral "this chat app". The client's self-declared name
 * NEVER leads (privacy-compliance: "never from the name the client
 * registered for itself") — a failed lookup must not turn a look-alike
 * client called "ChatGPT" back into "Connect ChatGPT?". The registered
 * name still shows, as the secondary line.
 */
export function consentDisplayName(vendor: ConnectorVendor | null): string {
  return vendor !== null ? CONSENT_VENDOR_NAMES[vendor] : CONSENT_FALLBACK_APP_NAME
}

/**
 * The consent page's lead paragraph (design decision 3): with a vendor, it
 * LEADS with the vendor's intent ("ChatGPT wants to draft workflows for
   you") and shows where the user goes back to; without one, it names no
 * app at all (the registered name is only the secondary line).
 */
export function consentLeadParagraph(
  vendor: ConnectorVendor | null,
  view: Pick<ConsentQueryView, 'clientName' | 'callbackHost'>,
): string {
  const name = consentDisplayName(vendor)
  if (vendor !== null) {
    return `${name} wants to draft workflows for you. After you answer, you go back to ${view.callbackHost} to finish.`
  }
  return `A chat app is asking to connect to your account so it can help you draft workflows in chat. After you answer, you go back to ${view.callbackHost} to finish.`
}

/**
 * The SECONDARY line naming the client's self-declared registration
 * ("registered as …") — shown only when a registered name exists AND is
 * not simply the vendor's own display name: an honest "Claude" client need
 * not repeat itself, and a look-alike client called "ChatGPT" against the
 * claude.ai callback is exposed rather than amplified.
 */
export function consentRegisteredLine(
  vendor: ConnectorVendor | null,
  view: Pick<ConsentQueryView, 'clientName'>,
): string | null {
  if (view.clientName === CONSENT_FALLBACK_APP_NAME) return null
  if (vendor !== null && view.clientName.toLowerCase() === CONSENT_VENDOR_NAMES[vendor].toLowerCase()) return null
  return `Registered as “${view.clientName}”.`
}

/**
 * The Settings "Connected chat apps" row's primary label (same rule as the
 * consent screen: the callback's vendor leads; the registered name is
 * secondary). Reuses the consent helpers over the app summary.
 */
export function connectorAppDisplayName(app: Pick<ConnectorAppSummary, 'clientName' | 'vendor'>): string {
  return consentDisplayName(app.vendor)
}

/** The Settings row's secondary "registered as …" text, same rule as the consent page. */
export function connectorAppRegisteredLine(app: Pick<ConnectorAppSummary, 'clientName' | 'vendor'>): string | null {
  return consentRegisteredLine(app.vendor, { clientName: app.clientName })
}

/** The POST /api/auth/oauth2/consent body exactly as the backend pins it. */
export interface ConsentDecisionBody {
  accept: boolean
  /** THE CONSENT URL'S QUERY STRING VERBATIM — never rebuilt or re-encoded. */
  oauth_query: string
}

/**
 * Builds the consent body. The query goes through byte-for-byte (the
 * backend verifies the plugin's signature over it); a blank query is refused
 * — there is nothing honest to send back.
 */
export function buildConsentBody(accept: boolean, oauthQuery: string): ConsentDecisionBody | null {
  if (oauthQuery.trim() === '') return null
  return { accept, oauth_query: oauthQuery }
}

/**
 * Copy for a failed consent POST — always retryable: until the request
 * succeeds nothing was decided server-side, so the user can simply try
 * again. The status/code detail rides along in parentheses (same voice as
 * billingPage.ts's error copy).
 */
export function consentDecisionErrorMessage(cause: unknown): string {
  const detail = cause instanceof Error ? cause.message : ''
  const base = 'The answer could not be sent — nothing was decided yet, so you can try again.'
  return detail === '' ? base : `${base} (${detail})`
}

/* ------------------------------------------------------------------ */
/* Settings → "Connected chat apps" (design decision 7: list + revoke) */
/* ------------------------------------------------------------------ */

/** Empty state: where connecting happens instead (extension task 4.1's flow). */
export const CONNECTED_APPS_EMPTY =
  'No chat apps connected. Connecting happens from the extension’s “Draft in my chat” flow — nothing to do here.'

/**
 * "Last used" cell: the backend stamps lastUsedAt on every verified MCP
 * request; null (never used) reads as the plain word "never", otherwise the
 * shared relative time ("3 minutes ago") as the Devices table does.
 */
export function connectorAppLastUsedLabel(lastUsedAt: string | null, nowMs: number): string {
  if (lastUsedAt === null) return 'never'
  return relativeTime(lastUsedAt, nowMs)
}

/**
 * The revoke confirmation (Devices page's window.confirm idiom). The copy
 * states the guarantee the backend makes (design decision 7 / privacy spec:
 * the next call is refused) and that reconnecting is possible.
 */
export function revokeConnectorAppConfirmMessage(clientName: string): string {
  return `Revoke “${clientName}”? It is signed out immediately — its next request is refused. You can connect it again from your chat app any time.`
}

/** The success notice after a revoke (200 `{ ok: true }`). */
export function revokeConnectorAppDoneMessage(clientName: string): string {
  return `Revoked ${clientName}. It is signed out immediately — its next request is refused.`
}

/**
 * The soft notice for the pinned 404 on revoke (unknown, foreign or
 * already-revoked client — the backend deliberately does not distinguish
 * them): the honest reading is "it is not connected", not an error.
 */
export const REVOKE_ALREADY_GONE_NOTICE = 'That app was already disconnected — the list is refreshed.'

/** True for the revoke route's pinned 404 (`connector-app-not-found`). */
export function isRevokeNotFound(cause: unknown): boolean {
  return cause instanceof ApiError && cause.status === 404
}

/* ------------------------------------------------------------------ */
/* Sign-in resume (backend contract 1: the plugin's loginPage chain)   */
/* ------------------------------------------------------------------ */

/** The authorize endpoint an OAuth sign-in resumes (better-auth's mount). */
export const AUTHORIZE_RESUME_BASE = '/api/auth/oauth2/authorize'

/**
 * True when a location.search looks like the plugin's sign-in redirect: the
 * three parameters an authorization request cannot lack — client_id,
 * redirect_uri and code_challenge (PKCE S256 is mandatory, design decision
 * 2). Blank values count as missing (same rule as the router). The plugin's
 * exp/iat/sig extras ride along untouched: they are inert to this check and
 * the resume sends them back as-is.
 */
export function isOAuthAuthorizeQuery(search: string): boolean {
  const params = new URLSearchParams(search)
  return (
    (params.get('client_id') ?? '').trim() !== '' &&
    (params.get('redirect_uri') ?? '').trim() !== '' &&
    (params.get('code_challenge') ?? '').trim() !== ''
  )
}

/**
 * `/api/auth/oauth2/authorize?<the query byte-for-byte>` — the resume the
 * plugin expects after sign-in (backend contract 1: re-GET authorize with
 * the FULL signed query; now carrying a session it proceeds to consent).
 * The raw string is concatenated, never re-encoded, so exp/iat/sig and the
 * encoding inside values survive exactly. null when this is not an OAuth
 * sign-in (the caller keeps its normal target, '/' today).
 */
export function buildAuthorizeResumeUrl(search: string): string | null {
  if (!isOAuthAuthorizeQuery(search)) return null
  const query = search.startsWith('?') ? search.slice(1) : search
  return `${AUTHORIZE_RESUME_BASE}?${query}`
}
