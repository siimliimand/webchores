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
 *
 * Task 6.1: the reply's `usageMetadata` is exposed OUT OF BAND on the
 * returned provider object (`lastUsage`, providerUsage.ts) — the send's
 * return value stays the raw reply text, and the builder session records
 * the device usage row from it.
 */

import type { DraftingTurn } from '@bwa/drafting'
import { DraftingApiError, networkError, providerErrorText } from './errors'
import type { DraftingFetch } from './anthropic'
import type { DraftingProviderWithUsage, ProviderUsage } from './providerUsage'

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

/** Reads one integer token count off the usage report; anything else is null (never guessed). */
function usageToken(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** The Generative Language `usageMetadata` (absent fields → null). */
function replyUsage(body: unknown): ProviderUsage {
  const usage = (body as { usageMetadata?: unknown } | null)?.usageMetadata
  if (typeof usage !== 'object' || usage === null) return { inputTokens: null, outputTokens: null }
  const record = usage as { promptTokenCount?: unknown; candidatesTokenCount?: unknown }
  return { inputTokens: usageToken(record.promptTokenCount), outputTokens: usageToken(record.candidatesTokenCount) }
}

export function createGoogleProvider(deps: GoogleProviderDeps): DraftingProviderWithUsage {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  return {
    model: deps.model,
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
      // Task 6.1: the usage rides out of band (providerUsage.ts) — the send's
      // return value stays the raw reply text, exactly as before.
      this.lastUsage = replyUsage(body)
      return replyText(body)
    },
  }
}

/**
 * The key-test probe (add-guided-builder task 4.4's test button): a MINIMAL
 * `generateContent` call — one tiny user turn — so a stored key can be
 * verified without drafting anything. Same transport + error mapping as the
 * provider above; the key travels in the `x-goog-api-key` HEADER only and
 * is the caller's responsibility to forget. Resolves when the call
 * succeeded; throws the mapped `DraftingApiError`.
 */
export async function testGoogleKey(input: { apiKey: string; model: string; fetch?: DraftingFetch; timeoutMs?: number }): Promise<void> {
  const doFetch = input.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init))
  const timeoutMs = input.timeoutMs ?? 15_000
  let response: Response
  try {
    response = await doFetch(`${GENERATIVE_BASE}/${encodeURIComponent(input.model)}:generateContent`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': input.apiKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
        generationConfig: { maxOutputTokens: 1 },
      }),
      signal: AbortSignal.timeout(timeoutMs),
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
}
