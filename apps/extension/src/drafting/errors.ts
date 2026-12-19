/**
 * The drafting provider error vocabulary (task 2.2 of add-own-ai-drafting):
 * every mapped failure of an API call becomes a `DraftingApiError` whose
 * `kind` the panel renders honestly (bad key → "check the key", quota →
 * "out of credits", network → "offline or blocked", …) WITHOUT ever echoing
 * the key: the message is built from the provider's error body only, and
 * the key travels in a header, never in a URL — pinned by both providers'
 * tests.
 *
 * add-hosted-ai-drafting (task 3.2) adds two SERVER answers to the
 * vocabulary: `plan_required` (the relay's 402 — the hosted route needs the
 * Solo plan) and `ai_cap` (the relay's 429 — a server-enforced cap was
 * reached). An `ai_cap` error carries the cap's `scope` and the `resetsAt`
 * instant the relay reported, so the panel can say plainly which cap was
 * hit and when it lifts (and offer the other routes).
 */

export type DraftingErrorKind =
  | 'bad_key'
  | 'quota'
  | 'network'
  | 'bad_request'
  | 'provider'
  /** The hosted relay's 402: the account's plan lacks hosted AI (add-hosted-ai-drafting). */
  | 'plan_required'
  /** No account is connected, so nothing was sent; never reported as a missing plan (add-ai-led-building 2.1). */
  | 'not_connected'
  /** The hosted relay's 429 `ai-cap`: a server-enforced cap (add-hosted-ai-drafting). */
  | 'ai_cap'
  /**
   * The hosted relay's 429 `trial-capacity` body: the GLOBAL daily trial cap
   * (add-guided-builder decision 9). Carries `resetsAt` but no scope on the
   * error itself — the builder session maps the kind to the panel's
   * `trial` cap scope.
   */
  | 'trial_capacity'

/** Which cap a `429 ai-cap` answer named. */
export type DraftingCapScope = 'workflow' | 'month'

/** A provider call failure with its mapped kind. `message` never contains the key. */
export class DraftingApiError extends Error {
  readonly kind: DraftingErrorKind
  /** ONLY on `ai_cap`: which cap was reached. */
  readonly capScope?: DraftingCapScope
  /** ONLY on a cap answer (`ai_cap`, `trial_capacity`): when the cap lifts (ISO). */
  readonly resetsAt?: string

  constructor(kind: DraftingErrorKind, message: string, cap?: { scope: DraftingCapScope; resetsAt: string } | { resetsAt: string }) {
    super(message)
    this.name = 'DraftingApiError'
    this.kind = kind
    this.capScope = cap !== undefined && 'scope' in cap ? cap.scope : undefined
    this.resetsAt = cap?.resetsAt
  }
}

/**
 * Pulls the provider's error text out of an error response body, truncated:
 * Anthropic shapes it as `{ error: { message } }`, Google as
 * `{ error: { message } }` too — fall back to the raw body, then the status.
 * The API key can never appear here (it rides a request header only).
 */
export async function providerErrorText(response: Response): Promise<string> {
  let text = ''
  try {
    text = await response.text()
  } catch {
    return `${response.status} ${response.statusText}`.trim()
  }
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown }
    const message = parsed.error?.message ?? parsed.message
    if (typeof message === 'string' && message.trim() !== '') return message.slice(0, 300)
  } catch {
    // Not JSON — fall through to the raw body.
  }
  const trimmed = text.trim()
  if (trimmed !== '') return trimmed.slice(0, 300)
  return `${response.status} ${response.statusText}`.trim()
}

/** Wraps a thrown fetch failure: anything that is not an HTTP status is network. */
export function networkError(error: unknown): DraftingApiError {
  const detail = error instanceof Error ? error.message : String(error)
  return new DraftingApiError('network', `The provider could not be reached: ${detail}`)
}
