/**
 * The vendor-call error vocabulary (add-hosted-ai-drafting task 2.2): every
 * failure of an `AiVendor.complete` call becomes an `AiVendorError` whose
 * `kind` the relay maps onto the drafting error vocabulary the device
 * already renders (network / quota / provider — design decision 6). The
 * vendor's message text is the provider's OWN error body (never user
 * content — request turns never enter an error message), so relaying the
 * message to the device is safe.
 */

export type AiVendorErrorKind =
  /** fetch rejected — the vendor could not be reached. */
  | 'network'
  /** 401/403/400: the server-side key or request is wrong — OUR misconfiguration, not the user's. */
  | 'auth'
  /** 429: the vendor's own rate limit / quota. */
  | 'quota'
  /** A 5xx (after the one retry) or any other unexpected vendor status. */
  | 'provider'

/** A vendor call failure with its mapped kind. `message` never contains user content. */
export class AiVendorError extends Error {
  readonly kind: AiVendorErrorKind

  constructor(kind: AiVendorErrorKind, message: string) {
    super(message)
    this.name = 'AiVendorError'
    this.kind = kind
  }
}

/** Wraps a thrown fetch failure: anything that is not an HTTP status is network. */
export function aiNetworkError(error: unknown): AiVendorError {
  const detail = error instanceof Error ? error.message : String(error)
  return new AiVendorError('network', `The AI vendor could not be reached: ${detail}`)
}

/**
 * Maps one non-OK vendor status onto its kind (the Google API's shape:
 * 400 INVALID_ARGUMENT / 403 PERMISSION_DENIED for a bad key, 429 quota —
 * mirroring the extension's google.ts mapping, server-side).
 */
export function aiVendorErrorForStatus(status: number, text: string): AiVendorError {
  if (status === 400 || status === 401 || status === 403) {
    return new AiVendorError('auth', `The AI vendor rejected the request (${status}): ${text}`)
  }
  if (status === 429) {
    return new AiVendorError('quota', `The AI vendor rate limit or quota was reached (429): ${text}`)
  }
  return new AiVendorError('provider', `The AI vendor request failed (${status}): ${text}`)
}
