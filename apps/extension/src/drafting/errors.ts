/**
 * The route-B provider error vocabulary (task 2.2): every mapped failure of
 * an API call becomes a `DraftingApiError` whose `kind` the panel renders
 * honestly (bad key → "check the key", quota → "out of credits", network →
 * "offline or blocked", …) WITHOUT ever echoing the key: the message is
 * built from the provider's error body only, and the key travels in a
 * header, never in a URL — pinned by both providers' tests.
 */

export type DraftingErrorKind = 'bad_key' | 'quota' | 'network' | 'bad_request' | 'provider'

/** A provider call failure with its mapped kind. `message` never contains the key. */
export class DraftingApiError extends Error {
  readonly kind: DraftingErrorKind

  constructor(kind: DraftingErrorKind, message: string) {
    super(message)
    this.name = 'DraftingApiError'
    this.kind = kind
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
