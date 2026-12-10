/**
 * The Google route-B provider (task 2.2): a `DraftingProvider` for the
 * Generative Language API, added under decision-log 013 — the recorded
 * browser-call (CORS) check PERMITTED Google: the preflight passes with
 * `content-type, x-goog-api-key`, the key works as a header, and Google's
 * own SDK ships a browser mode. No opt-in header is needed; the key travels
 * in the `x-goog-api-key` HEADER only, so no error path can echo it.
 *
 * Endpoint: POST
 * `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent`.
 * The core's `user`/`assistant` turns map to Gemini's `user`/`model` roles.
 *
 * Error mapping (mirrors anthropic.ts): 400/403 → bad_key (Google reports an
 * invalid key as 400 INVALID_ARGUMENT / 403 PERMISSION_DENIED), 429 → quota,
 * fetch/TypeError → network, every other status → provider.
 */

import type { DraftingProvider, DraftingTurn } from '@bwa/drafting'
import { DraftingApiError, networkError, providerErrorText } from './errors'
import type { DraftingFetch } from './anthropic'

const GENERATIVE_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

export interface GoogleProviderDeps {
  /** Reads the stored key at SEND time (a key removed mid-session stops being sent). */
  getApiKey: () => Promise<string>
  model: string
  /** Injectable fetch (tests). Default: the ambient fetch. */
  fetch?: DraftingFetch
}

/** Joins the first candidate's text parts. */
function replyText(body: unknown): string {
  const candidates = (body as { candidates?: unknown } | null)?.candidates
  if (!Array.isArray(candidates)) return ''
  const parts = (candidates[0] as { content?: { parts?: unknown } } | undefined)?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts
    .map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .join('')
}

export function createGoogleProvider(deps: GoogleProviderDeps): DraftingProvider {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  return {
    async send(turns: readonly DraftingTurn[]): Promise<string> {
      const apiKey = await deps.getApiKey()
      let response: Response
      try {
        response = await doFetch(`${GENERATIVE_BASE}/${encodeURIComponent(deps.model)}:generateContent`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            // Decision-log 013: the CORS allowlist covers this header, so the
            // browser call is documented support — same rule as Anthropic's
            // opt-in header (design.md decision 5).
            'x-goog-api-key': apiKey,
          },
          body: JSON.stringify({
            contents: turns.map((turn) => ({
              role: turn.role === 'assistant' ? 'model' : 'user',
              parts: [{ text: turn.content }],
            })),
          }),
        })
      } catch (error: unknown) {
        throw networkError(error)
      }
      if (!response.ok) {
        const text = await providerErrorText(response)
        if (response.status === 400 || response.status === 403 || response.status === 401) {
          throw new DraftingApiError('bad_key', `Google rejected the API key (${response.status}): ${text}`)
        }
        if (response.status === 429) throw new DraftingApiError('quota', `Google rate limit or quota reached (429): ${text}`)
        throw new DraftingApiError('provider', `Google request failed (${response.status}): ${text}`)
      }
      const body: unknown = await response.json()
      return replyText(body)
    },
  }
}
