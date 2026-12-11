/**
 * The chat-vendor redirect-URI allowlist (change add-chat-connector, task
 * 2.2; decision-log 018 — researched and verified 2026-12-10 against
 * Claude's connector docs; ChatGPT's facts re-verified 2026-12-11,
 * decision-log 019).
 *
 * This module is the SINGLE place to adjust the list. It is enforced through
 * the OAuth provider's `validateRedirectUri` hook (the plugin calls it for
 * every authorize request, after its own default matcher — exact match
 * against registered URIs, with RFC 8252 loopback port-agnostic matching for
 * native clients — has run).
 *
 * Enforcement point, precisely (verified in the installed
 * @better-auth/oauth-provider 1.7.30 source): the hook runs at AUTHORIZE
 * time for every client, and returning false rejects the URI before any code
 * can be minted. Client REGISTRATION (DCR) is deliberately NOT host-gated by
 * the plugin ("Client registration is unchanged" — its own option docs) and
 * there is no registration hook to hang our policy on; a client that
 * registers a foreign https callback therefore exists but can never obtain
 * an authorization code — authorize is the security boundary, and this hook
 * is where the allowlist bites. The plugin also applies its own transport
 * policy before the hook (https required, plain http only on loopback for
 * native clients) and its default matcher only ever matches URIs REGISTERED
 * for the client, so this hook narrows — never widens — what the plugin
 * would otherwise accept.
 *
 * Vendors (add-chatgpt-connector task 2.1, design decision 2): every entry
 * carries a vendor id, and an entry is accepted only while its vendor is
 * switched on in `CONNECTOR_VENDORS` (a comma list parsed and validated at
 * boot in src/env.ts — the default is `claude`, so production changes
 * nothing until the owner adds `chatgpt` and restarts). Enablement is
 * therefore DERIVED from configuration at every check, never stored on the
 * entries: turning a vendor on or off is a restart, not a release, and the
 * allowlist stays the one place holding the URLs. Vendor IDENTITY
 * (`vendorForRedirectUri`) deliberately ignores enablement — it names the
 * allowlisted callback a client used, which stays true after a switch-off
 * (existing grants keep their vendor label; authorize refuses NEW ones).
 */

/** The known chat-vendor ids. `CONNECTOR_VENDORS` validates against this list. */
export const CONNECTOR_VENDOR_IDS = ['claude', 'chatgpt'] as const

export type ConnectorVendorId = (typeof CONNECTOR_VENDOR_IDS)[number]

/**
 * Parses the `CONNECTOR_VENDORS` env value into the enabled vendor ids:
 * comma-separated, whitespace-tolerant, case-tolerant, duplicate-free.
 * Unset/blank → the default `[claude]` (production changes nothing until
 * the owner opts in). Unknown ids and an empty result throw — a half-typed
 * vendor list must fail at boot, never silently narrow or widen at the
 * first authorize request.
 */
export function parseConnectorVendors(raw: string | undefined): ConnectorVendorId[] {
  if (raw === undefined || raw.trim() === '') return ['claude']
  const ids: ConnectorVendorId[] = []
  for (const piece of raw.split(',')) {
    const id = piece.trim().toLowerCase()
    if (id === '') continue
    if (!(CONNECTOR_VENDOR_IDS as readonly string[]).includes(id)) {
      throw new Error(`CONNECTOR_VENDORS: unknown chat vendor ${JSON.stringify(piece.trim())} — known ids: ${CONNECTOR_VENDOR_IDS.join(', ')}`)
    }
    if (!ids.includes(id as ConnectorVendorId)) ids.push(id as ConnectorVendorId)
  }
  if (ids.length === 0) {
    throw new Error(`CONNECTOR_VENDORS is set but parses to no vendor ids — at least one of: ${CONNECTOR_VENDOR_IDS.join(', ')}`)
  }
  return ids
}

/** One allowlist entry: an exact callback URL, optionally port-agnostic. */
export interface VendorRedirectUri {
  /** scheme + host + path (no query, no fragment) — the match shape. */
  url: string
  /**
   * RFC 8252 loopback rule: match any PORT on the same loopback host (the
   * port is ephemeral at the client's discretion). Non-loopback entries
   * match the exact host and path.
   */
  loopback: boolean
  /** The chat vendor this callback belongs to (gated by CONNECTOR_VENDORS). */
  vendor: ConnectorVendorId
  /** Why the entry exists (names the vendor + surface, for review). */
  description: string
}

/**
 * Claude's entries — verified 2026-12-10 via Claude's connector docs
 * (decision-log 018, fact 5):
 * - hosted Claude (claude.ai web, Desktop, mobile, Cowork) uses EXACTLY
 *   https://claude.ai/api/mcp/auth_callback;
 * - Claude Code uses an RFC 8252 loopback redirect on an ephemeral port; its
 *   client metadata declares http://localhost/callback and
 *   http://127.0.0.1/callback, matched PORT-AGNOSTICALLY;
 * - NO claude.com / console.anthropic.com connector callbacks exist — do not
 *   add them.
 *
 * ChatGPT's entry — verified 2026-12-11 (decision-log 019): ONLY the stable
 * callback. ChatGPT selects `https://chatgpt.com/connector_platform_oauth_redirect`
 * when the AS meets RFC 9207 issuer identification (we do — the flag is
 * advertised and task 2.2 pins `iss` on every authorization response) and
 * per-connector `…/connector/oauth/{callback_id}` URLs otherwise. We meet
 * RFC 9207, so only the stable URL is allowed; a path pattern for
 * `callback_id` would widen the allowlist for no gain.
 */
export const REDIRECT_URI_ALLOWLIST: readonly VendorRedirectUri[] = [
  {
    url: 'https://claude.ai/api/mcp/auth_callback',
    loopback: false,
    vendor: 'claude',
    description: 'Claude hosted apps: claude.ai web, Desktop, mobile, Cowork',
  },
  {
    url: 'http://localhost/callback',
    loopback: true,
    vendor: 'claude',
    description: 'Claude Code on this machine (loopback, any port — RFC 8252)',
  },
  {
    url: 'http://127.0.0.1/callback',
    loopback: true,
    vendor: 'claude',
    description: 'Claude Code on this machine (loopback IP form, any port)',
  },
  {
    url: 'https://chatgpt.com/connector_platform_oauth_redirect',
    loopback: false,
    vendor: 'chatgpt',
    description:
      'ChatGPT (Business/Enterprise/Edu, web) — stable callback, requires RFC 9207 iss on every authorization response (decision-log 019); switched on via CONNECTOR_VENDORS',
  },
]

/** Loopback hosts per RFC 8252 §1.2 (the port is never part of the match). */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')
}

function parseUri(uri: string): URL | null {
  try {
    const url = new URL(uri)
    if (url.hash !== '' || url.username !== '' || url.password !== '' || url.search !== '') return null
    return url
  } catch {
    return null
  }
}

/** One entry against one parsed URI (shape match; enablement is the caller's filter). */
function matchesEntry(url: URL, entry: VendorRedirectUri): boolean {
  let allowed: URL
  try {
    allowed = new URL(entry.url)
  } catch {
    return false
  }
  if (url.protocol !== allowed.protocol) return false
  if (url.pathname !== allowed.pathname) return false
  if (entry.loopback) {
    // Same loopback host, ANY port — but never a NON-loopback host that
    // merely ends in the name.
    if (url.protocol !== 'http:') return false
    return isLoopbackHostname(url.hostname)
  }
  return url.hostname === allowed.hostname && url.port === allowed.port
}

/**
 * True when `uri` is one of the allowlisted callbacks of the ENABLED
 * vendors (loopback entries: any port; everything else exact host + path).
 * Fragments/userinfo/queries never match — the entries are path-exact and
 * queryless. This is the authorize-time check: a switched-off vendor's
 * callback is refused before any code exists.
 */
export function isAllowedVendorRedirectUri(uri: string, vendors: readonly ConnectorVendorId[]): boolean {
  const url = parseUri(uri)
  if (url === null) return false
  for (const entry of REDIRECT_URI_ALLOWLIST) {
    if (!vendors.includes(entry.vendor)) continue
    if (matchesEntry(url, entry)) return true
  }
  return false
}

/**
 * The vendor id of the allowlist entry `uri` matches, or null — identity
 * only, ignoring enablement (a ChatGPT-callback client stays labelled
 * "chatgpt" after a switch-off; only NEW authorizations are refused). Used
 * by the Settings connected-apps list and the consent page's vendor lookup:
 * the vendor is named by the VERIFIED callback, never by the client's
 * self-declared registration name.
 */
export function vendorForRedirectUri(uri: string): ConnectorVendorId | null {
  const url = parseUri(uri)
  if (url === null) return null
  for (const entry of REDIRECT_URI_ALLOWLIST) {
    if (matchesEntry(url, entry)) return entry.vendor
  }
  return null
}

/**
 * The `validateRedirectUri` hook handed to mcp() in src/auth/auth.ts, bound
 * to the boot-validated `CONNECTOR_VENDORS` list (design decision 2 — one
 * closure per auth instance, no hidden module state to race between test
 * apps).
 *
 * `defaultResult` is the plugin's own verdict (exact registered match, with
 * RFC 8252 loopback port-agnostic matching already applied for native
 * clients). We can only NARROW: a URI the plugin did not match is refused
 * even if some vendor entry looks similar — the client must have REGISTERED
 * the callback, this list only says which registered callbacks we serve.
 * Throwing is treated as rejection by the provider; returning false is the
 * honest path.
 */
export function makeConnectorRedirectValidator(vendors: readonly ConnectorVendorId[]) {
  return (redirectUri: string, _registeredUris: readonly string[], defaultResult: boolean): boolean => {
    if (!defaultResult) return false
    return isAllowedVendorRedirectUri(redirectUri, vendors)
  }
}
