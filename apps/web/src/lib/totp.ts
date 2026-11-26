/**
 * Two-factor view models: parsing the otpauth URI (for the "secret as text"
 * line under the QR), the enable endpoint's response shape, the sign-in
 * two-factor challenge signal, and the user's two-factor flag. Pure module —
 * everything is defensive parsing over `unknown` because these bodies cross
 * the Better Auth boundary and strict TS deserves honest narrowing.
 */

export interface TotpUriInfo {
  /** The URI's issuer, from the `issuer` query or the label prefix. */
  issuer: string | null
  /** The account label (after the last '/' — 'Issuer:account' split when present). */
  accountLabel: string | null
  /** The base32 secret from the `secret` query; null when missing. */
  secret: string | null
}

/**
 * Parses `otpauth://totp/<label>?secret=…&issuer=…` — the URI the backend's
 * two-factor enable returns and the QR encodes. Uses URL parsing on a
 * https-substituted scheme (URL flattens unknown schemes' paths), so it works
 * in browsers and plain Node alike.
 */
export function parseTotpUri(uri: string): TotpUriInfo {
  const empty = { issuer: null, accountLabel: null, secret: null } satisfies TotpUriInfo
  if (!uri.startsWith('otpauth://totp/')) return empty
  try {
    const url = new URL(uri.replace(/^otpauth:\/\//, 'https://'))
    const rawLabel = decodeURIComponent(url.pathname.replace(/^\//, ''))
    const colonIndex = rawLabel.indexOf(':')
    const queryIssuer = url.searchParams.get('issuer')?.trim() ?? ''
    const labelIssuer = colonIndex > 0 ? rawLabel.slice(0, colonIndex).trim() : ''
    const secret = url.searchParams.get('secret')?.trim() ?? ''
    return {
      issuer: queryIssuer !== '' ? queryIssuer : labelIssuer !== '' ? labelIssuer : null,
      accountLabel:
        colonIndex > 0 ? rawLabel.slice(colonIndex + 1).trim() : rawLabel !== '' ? rawLabel : null,
      secret: secret !== '' ? secret : null,
    }
  } catch {
    return empty
  }
}

export interface TotpEnableView {
  totpURI: string
  /** The secret as text (from the URI) to show under the QR. */
  secret: string | null
  /** The one-time backup codes — shown once, then never again. */
  backupCodes: string[]
}

/**
 * Parses `POST /api/auth/two-factor/enable`'s response
 * (`{ totpURI, backupCodes }`). Null when either field is unusable — the UI
 * refuses to start an enrolment it cannot display honestly.
 */
export function parseEnableResult(data: unknown): TotpEnableView | null {
  if (typeof data !== 'object' || data === null) return null
  const record = data as { totpURI?: unknown; backupCodes?: unknown }
  if (typeof record.totpURI !== 'string' || record.totpURI === '') return null
  if (!Array.isArray(record.backupCodes) || record.backupCodes.length === 0) return null
  const backupCodes = record.backupCodes.filter((code): code is string => typeof code === 'string' && code !== '')
  if (backupCodes.length === 0) return null
  return { totpURI: record.totpURI, secret: parseTotpUri(record.totpURI).secret, backupCodes }
}

/**
 * True when the sign-in response is the 2FA challenge (`{twoFactorRedirect:
 * true}` + challenge cookie): the password was right, a code is still needed.
 */
export function isTwoFactorChallenge(data: unknown): data is { twoFactorRedirect: true } {
  return (
    typeof data === 'object' && data !== null && (data as { twoFactorRedirect?: unknown }).twoFactorRedirect === true
  )
}

/** Reads the user's `twoFactorEnabled` flag defensively off the session user. */
export function userTwoFactorEnabled(user: unknown): boolean {
  if (typeof user !== 'object' || user === null) return false
  return (user as { twoFactorEnabled?: unknown }).twoFactorEnabled === true
}
