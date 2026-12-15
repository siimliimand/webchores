/**
 * The first-site card's pure helpers (task 2.1 of add-onboarding): hostname
 * validation and the per-scheme origin pair for the grant.
 *
 * DELIBERATE DUPLICATE of recorder/review.ts (`normalizeRecordHost`,
 * `validateRecordForm`'s host checks, `recordOriginPair`): STORE_THIN
 * tree-shakes recorder-only modules out of the store build, so onboarding
 * must not import `recorder/` — the helpers are mirrored here instead. The
 * mirror keeps the SAME hostname rule (`hostnamePattern`, straight from the
 * schema package) and the SAME error voice, so the guide's first-site card
 * and the recorder's record form behave and speak identically. The
 * per-scheme pair (`http://…` + `https://…`, NEVER `*://`) is the Chrome 158
 * convention recorded in docs/soak-findings.md finding 1 and lib/approval.ts.
 *
 * No react, no `#imports`, no messaging — plain Node-testable.
 */

import { hostnamePattern } from '@bwa/workflow-schema'

/**
 * Normalizes what the user typed into the site field: surrounding
 * whitespace gone, an accidentally pasted scheme and path stripped, domain
 * lowercased, trailing dots gone — the bare-hostname shape
 * `hostnamePattern` judges. Mirrors recorder/review.ts
 * `normalizeRecordHost` (see the header: deliberate duplicate).
 */
export function normalizeOnboardingHost(raw: string): string {
  let host = raw.trim().toLowerCase()
  // Tolerate a pasted URL: strip scheme and everything after the host.
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  const slash = host.search(/[/?#]/)
  if (slash !== -1) host = host.slice(0, slash)
  host = host.replace(/\.+$/, '')
  return host
}

/**
 * Validates the first-site card's site input BEFORE the click's permission
 * request: the host must be a bare hostname shape (the grant — and every
 * later workflow approval — is hostname-based). The error voice mirrors
 * recorder/review.ts `validateRecordForm`; there is no workflow-name check
 * here (the guide asks for a site only). Returns the inline error, or null
 * when the host is usable.
 */
export function onboardingSiteError(rawHost: string): string | null {
  const host = normalizeOnboardingHost(rawHost)
  if (host === '') {
    return 'Enter the site to allow, e.g. portal.supplier.example.'
  }
  if (!hostnamePattern.test(host)) {
    return `"${host}" is not a bare hostname (lowercase, no port, no path) — e.g. portal.supplier.example.`
  }
  return null
}

/**
 * The per-scheme origin pair the first-site grant needs:
 * `http://*.host/*` + `https://*.host/*` — NEVER the `*://` scheme
 * (docs/soak-findings.md finding 1: Chrome 158 rejects star-scheme permission requests;
 * lib/approval.ts records the same convention for approvals). Normalizes
 * its input, so the wrapper can pass exactly what the card holds.
 */
export function onboardingSitePair(rawHost: string): string[] {
  const host = normalizeOnboardingHost(rawHost)
  return [`http://*.${host}/*`, `https://*.${host}/*`]
}
