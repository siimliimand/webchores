/**
 * The chat-vendor redirect-URI allowlist (change add-chat-connector, task
 * 2.2; decision-log 018 — researched and verified 2026-12-10 against
 * Claude's connector docs).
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
 */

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
  /**
   * Enabled entries gate authorization today. The future ChatGPT callback is
   * listed but DISABLED until its connector work starts (decision-log 018:
   * ChatGPT phase-3, admin-gated, EU availability unconfirmed) — flip
   * `enabled` in one place when that day comes.
   */
  enabled: boolean
  /** Why the entry exists (names the vendor + surface, for review). */
  description: string
}

/**
 * Verified 2026-12-10 via Claude's connector docs (decision-log 018, fact 5):
 * - hosted Claude (claude.ai web, Desktop, mobile, Cowork) uses EXACTLY
 *   https://claude.ai/api/mcp/auth_callback;
 * - Claude Code uses an RFC 8252 loopback redirect on an ephemeral port; its
 *   client metadata declares http://localhost/callback and
 *   http://127.0.0.1/callback, matched PORT-AGNOSTICALLY;
 * - NO claude.com / console.anthropic.com connector callbacks exist — do not
 *   add them.
 */
export const REDIRECT_URI_ALLOWLIST: readonly VendorRedirectUri[] = [
  {
    url: 'https://claude.ai/api/mcp/auth_callback',
    loopback: false,
    enabled: true,
    description: 'Claude hosted apps: claude.ai web, Desktop, mobile, Cowork',
  },
  {
    url: 'http://localhost/callback',
    loopback: true,
    enabled: true,
    description: 'Claude Code on this machine (loopback, any port — RFC 8252)',
  },
  {
    url: 'http://127.0.0.1/callback',
    loopback: true,
    enabled: true,
    description: 'Claude Code on this machine (loopback IP form, any port)',
  },
  {
    url: 'https://chatgpt.com/connector_platform_oauth_redirect',
    loopback: false,
    enabled: false,
    description:
      'Future ChatGPT — requires RFC 9207 iss on responses, which the provider already advertises (authorization_response_iss_parameter_supported: true); disabled until the ChatGPT connector work starts',
  },
]

/** Loopback hosts per RFC 8252 §1.2 (the port is never part of the match). */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname) || hostname.endsWith('.localhost')
}

/**
 * True when `uri` is one of the allowlisted callbacks (for loopback entries,
 * any port; everything else exact host + path). Fragments/userinfo/queries
 * never match — the entries are path-exact and queryless.
 */
export function isAllowedVendorRedirectUri(uri: string): boolean {
  let url: URL
  try {
    url = new URL(uri)
  } catch {
    return false
  }
  if (url.hash !== '' || url.username !== '' || url.password !== '' || url.search !== '') return false
  for (const entry of REDIRECT_URI_ALLOWLIST) {
    if (!entry.enabled) continue
    let allowed: URL
    try {
      allowed = new URL(entry.url)
    } catch {
      continue
    }
    if (url.protocol !== allowed.protocol) continue
    if (url.pathname !== allowed.pathname) continue
    if (entry.loopback) {
      // Same loopback host, ANY port — but never a NON-loopback host that
      // merely ends in the name.
      if (url.protocol !== 'http:') continue
      if (!isLoopbackHostname(url.hostname)) continue
      return true
    }
    if (url.hostname === allowed.hostname && url.port === allowed.port) return true
  }
  return false
}

/**
 * The `validateRedirectUri` hook handed to mcp() in src/auth/auth.ts.
 *
 * `defaultResult` is the plugin's own verdict (exact registered match, with
 * RFC 8252 loopback port-agnostic matching already applied for native
 * clients). We can only NARROW: a URI the plugin did not match is refused
 * even if some vendor entry looks similar — the client must have REGISTERED
 * the callback, this list only says which registered callbacks we serve.
 * Throwing is treated as rejection by the provider; returning false is the
 * honest path.
 */
export function validateConnectorRedirectUri(
  redirectUri: string,
  _registeredUris: readonly string[],
  defaultResult: boolean,
): boolean {
  if (!defaultResult) return false
  return isAllowedVendorRedirectUri(redirectUri)
}
