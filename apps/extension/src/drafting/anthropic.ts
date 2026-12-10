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
 */

import type { DraftingProvider, DraftingTurn } from '@bwa/drafting'
import { DraftingApiError, networkError, providerErrorText } from './errors'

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

export function createAnthropicProvider(deps: AnthropicProviderDeps): DraftingProvider {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => fetch(input, init))
  return {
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
      return replyText(body)
    },
  }
}
