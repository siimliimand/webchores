/**
 * The site boundary at run time (task 3.9, design.md decision 9).
 *
 * Enforced twice around every page action:
 * 1. `checkUrlAllowed` — BEFORE `openPage`, on the resolved (interpolated)
 *    URL of a navigate step. This is where an input pointing at another site
 *    is caught, because the check sees the resolved URL, not the template.
 * 2. `assertWithinSites` — AFTER `openPage`, on the session's current URL.
 *    When the tab sits on another domain (a redirect to a sign-in provider,
 *    say), the run refuses any read or action there.
 *
 * The host-name rule mirrors the schema package's static `DOMAIN_MISMATCH`
 * validation, applied here to resolved URLs: a host qualifies when it equals
 * a declared domain or is a subdomain of one. Unparseable URLs fail CLOSED.
 */

export type UrlBoundaryResult = { allowed: true } | { allowed: false; host: string }

/**
 * True-shaped result when `resolvedUrl`'s host equals or is a subdomain of
 * one of `domains`; false-shaped otherwise, naming the offending host. An
 * unparseable URL is never allowed (`host` is the empty string then).
 */
export function checkUrlAllowed(resolvedUrl: string, domains: readonly string[]): UrlBoundaryResult {
  let host = ''
  try {
    host = new URL(resolvedUrl).hostname.toLowerCase()
  } catch {
    return { allowed: false, host: '' }
  }
  if (host === '') return { allowed: false, host }

  for (const domain of domains) {
    const declared = domain.toLowerCase()
    // `endsWith('.' + domain)` — not `endsWith(domain)` — so that
    // "evilexample.com" does not pass for "example.com".
    if (host === declared || host.endsWith(`.${declared}`)) return { allowed: true }
  }
  return { allowed: false, host }
}

export type SiteBoundaryResult =
  | { ok: true }
  | { ok: false; code: 'OFF_SITE'; host: string; message: string }

/**
 * Refusal-shaped check used after `openPage`: when the tab sits on a domain
 * outside the workflow's declared sites, no read and no action may happen
 * there. The message names the offending host and the declared domains so
 * the failure report can name the domain (delta requirement "Runs stay
 * inside the workflow's approved sites").
 */
export function assertWithinSites(sessionUrl: string, domains: readonly string[]): SiteBoundaryResult {
  const check = checkUrlAllowed(sessionUrl, domains)
  if (check.allowed) return { ok: true }
  const declared = domains.join(', ')
  const hostPart =
    check.host === ''
      ? 'is not a parseable URL'
      : `sits on "${check.host}", which is not among the declared sites`
  return {
    ok: false,
    code: 'OFF_SITE',
    host: check.host,
    message: `The automation tab ${hostPart} (${declared}); the run refuses any read or action on it.`,
  }
}
