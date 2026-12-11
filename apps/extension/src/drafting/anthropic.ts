/**
 * The Anthropic route-B provider (task 2.2, design.md decisions 1 and 5): a
 * `DraftingProvider` that sends the whole turn list to
 * `https://api.anthropic.com/v1/messages` and returns the reply's text.
 *
 * Browser calls are documented: the `anthropic-dangerous-direct-browser-access:
 * true` header opts in (decision 5). The API key travels in the `x-api-key`
 * HEADER only — never a URL, so no error path can echo it (pinned by tests).
 *
 * Error mapping (task 2.2): 401 → bad_key, 429 → quota, 400 → bad_request
 * (the provider's message rides along), fetch/TypeError → network, every
 * other status → provider.
 *
 * Task 6.1: the reply's `usage` block is exposed OUT OF BAND on the
 * returned provider object (`lastUsage`, providerUsage.ts) — the send's
 * return value stays the raw reply text, and the builder session records
 * the device usage row from it.
 */

import type { DraftingTurn } from '@bwa/drafting'
import { DraftingApiError, networkError, providerErrorText } from './errors'
import type { DraftingProviderWithUsage, ProviderUsage } from './providerUsage'

const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages'
const ANTHROPIC_VERSION = '2023-06-01'
/** One draft answer's budget; a full workflow document fits comfortably. */
const MAX_TOKENS = 8192

/** The fetch seam (lib/backend.ts `FetchLike` shape); tests inject a fake. */
export type DraftingFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface AnthropicProviderDeps {
  /** Reads the stored key at SEND time (a key removed mid-session stops being sent). */
  getApiKey: () => Promise<string>
  model: string
  /** Injectable fetch (tests). Default: the ambient fetch. */
  fetch?: DraftingFetch
}

/** Joins the reply's text blocks (the Messages API may split content). */
function replyText(body: unknown): string {
  const content = (body as { content?: unknown } | null)?.content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text' ? (block as { text?: unknown }).text : undefined))
    .filter((text): text is string => typeof text === 'string')
    .join('')
}

/** Reads one integer token count off the usage report; anything else is null (never guessed). */
function usageToken(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** The Messages API's `usage: { input_tokens, output_tokens }` (absent fields → null). */
function replyUsage(body: unknown): ProviderUsage {
  const usage = (body as { usage?: unknown } | null)?.usage
  if (typeof usage !== 'object' || usage === null) return { inputTokens: null, outputTokens: null }
  const record = usage as { input_tokens?: unknown; output_tokens?: unknown }
  return { inputTokens: usageToken(record.input_tokens), outputTokens: usageToken(record.output_tokens) }
}

export function createAnthropicProvider(deps: AnthropicProviderDeps): DraftingProviderWithUsage {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  return {
    model: deps.model,
    async send(turns: readonly DraftingTurn[]): Promise<string> {
      const apiKey = await deps.getApiKey()
      let response: Response
      try {
        response = await doFetch(ANTHROPIC_MESSAGES_URL, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': apiKey,
            'anthropic-version': ANTHROPIC_VERSION,
            // The documented browser-call opt-in (design.md decision 5).
            'anthropic-dangerous-direct-browser-access': 'true',
          },
          body: JSON.stringify({
            model: deps.model,
            max_tokens: MAX_TOKENS,
            messages: turns.map((turn) => ({ role: turn.role, content: turn.content })),
          }),
        })
      } catch (error: unknown) {
        throw networkError(error)
      }
      if (!response.ok) {
        const text = await providerErrorText(response)
        if (response.status === 401) throw new DraftingApiError('bad_key', `Anthropic rejected the API key (401): ${text}`)
        if (response.status === 429) throw new DraftingApiError('quota', `Anthropic rate limit or quota reached (429): ${text}`)
        if (response.status === 400) throw new DraftingApiError('bad_request', `Anthropic rejected the request (400): ${text}`)
        throw new DraftingApiError('provider', `Anthropic request failed (${response.status}): ${text}`)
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
 * live Messages call — one user turn, `max_tokens: 1` — so a stored key can
 * be verified without drafting anything. Same transport + error mapping as
 * the provider above; the key travels in the `x-api-key` HEADER only (never
 * a URL, never a log) and is the caller's responsibility to forget.
 * Resolves when the call succeeded; throws the mapped `DraftingApiError`.
 */
export async function testAnthropicKey(input: { apiKey: string; model: string; fetch?: DraftingFetch; timeoutMs?: number }): Promise<void> {
  const doFetch = input.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init))
  const timeoutMs = input.timeoutMs ?? 15_000
  let response: Response
  try {
    response = await doFetch(ANTHROPIC_MESSAGES_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': input.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
        'anthropic-dangerous-direct-browser-access': 'true',
      },
      body: JSON.stringify({
        model: input.model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error: unknown) {
    throw networkError(error)
  }
  if (!response.ok) {
    const text = await providerErrorText(response)
    if (response.status === 401) throw new DraftingApiError('bad_key', `Anthropic rejected the API key (401): ${text}`)
    if (response.status === 429) throw new DraftingApiError('quota', `Anthropic rate limit or quota reached (429): ${text}`)
    if (response.status === 400) throw new DraftingApiError('bad_request', `Anthropic rejected the request (400): ${text}`)
    throw new DraftingApiError('provider', `Anthropic request failed (${response.status}): ${text}`)
  }
}
