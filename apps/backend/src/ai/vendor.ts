/**
 * The vendor seam (add-hosted-ai-drafting design decision 2): the backend
 * calls the route-A AI vendor ONLY through `AiVendor`, so the decision-log
 * 016 choice stays swappable. The device never talks to the vendor — the
 * relay is the only caller.
 *
 * - `createOpenRouterAiVendor` — the chosen implementation (decision-log
 *   017, amending 016): OpenRouter's EU in-region endpoint with Zero-Data-
 *   Retention routing pinned on EVERY request (`provider.zdr: true`,
 *   `provider.data_collection: "deny"` — living in the adapter, not the
 *   caller). One server-side retry on a vendor 5xx (task 2.2); a quota/auth
 *   answer is never retried.
 * - `createGoogleAiVendor` — the tested FALLBACK (decision-log 016's
 *   original choice; the swap back is `AI_VENDOR=google`).
 * - `ScriptedAiVendor` — the fake for every test and for the e2e run
 *   (AI_VENDOR=scripted): a fixed answer sequence, deterministic fabricated
 *   usage, never a network call. Refused in production by env parsing.
 */

import { aiNetworkError, aiVendorErrorForStatus, AiVendorError } from './errors.js'

/** One conversation turn, the same shape `packages/drafting` builds. */
export interface AiVendorTurn {
  role: 'user' | 'assistant'
  content: string
}

/** The token counts as the vendor's response reported them. */
export interface AiUsageReport {
  inputTokens: number
  outputTokens: number
}

export interface AiCompletion {
  /** The model's raw reply text (the device parses and validates it). */
  text: string
  /**
   * The usage the vendor reported, or null when the response carried none —
   * the relay then keeps the reservation's worst case and fires an alert
   * (design decision 3: "an alert fires").
   */
  usage: AiUsageReport | null
}

export interface AiVendor {
  /** The stored vendor id (ai_usage.vendor); 'scripted' is the test fake. */
  readonly id: 'google' | 'openrouter' | 'scripted'
  /** The model id sent with every call (ai_usage.model). */
  readonly model: string
  complete(turns: readonly AiVendorTurn[], opts?: { signal?: AbortSignal }): Promise<AiCompletion>
}

/** The fetch seam (tests inject a fake; default the ambient fetch). */
export type AiVendorFetch = (input: string, init?: RequestInit) => Promise<Response>

export interface GoogleAiVendorDeps {
  apiKey: string
  model: string
  /** Injectable fetch (tests). Default: the ambient fetch. */
  fetch?: AiVendorFetch
  /** The generation budget carried with every request (pricing.ts's default). */
  maxOutputTokens?: number
}

const GENERATIVE_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

/** Joins the first candidate's text parts (the same reply shape route B reads). */
function replyText(body: unknown): string {
  const candidates = (body as { candidates?: unknown } | null)?.candidates
  if (!Array.isArray(candidates)) return ''
  const parts = (candidates[0] as { content?: { parts?: unknown } } | undefined)?.content?.parts
  if (!Array.isArray(parts)) return ''
  return parts
    .map((part) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
    .join('')
}

/** The usage block, or null when the response carried none (design decision 3). */
function usageOf(body: unknown): AiUsageReport | null {
  const usage = (body as { usageMetadata?: unknown } | null)?.usageMetadata
  if (typeof usage !== 'object' || usage === null) return null
  const inputTokens = (usage as { promptTokenCount?: unknown }).promptTokenCount
  const outputTokens = (usage as { candidatesTokenCount?: unknown }).candidatesTokenCount
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return null
  return { inputTokens, outputTokens }
}

/** One HTTP call; throws AiVendorError on every failure (mapping in errors.ts). */
async function callOnce(deps: GoogleAiVendorDeps, turns: readonly AiVendorTurn[], signal?: AbortSignal): Promise<AiCompletion> {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))
  let response: Response
  try {
    response = await doFetch(`${GENERATIVE_BASE}/${encodeURIComponent(deps.model)}:generateContent`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // The key travels in a HEADER only — never a URL, so no error path
        // can echo it (the same rule as the extension's route-B providers).
        'x-goog-api-key': deps.apiKey,
      },
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        contents: turns.map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.content }],
        })),
        generationConfig: { maxOutputTokens: deps.maxOutputTokens ?? 8192 },
      }),
    })
  } catch (error: unknown) {
    throw aiNetworkError(error)
  }
  if (!response.ok) {
    // The vendor's error body, truncated — provider text, never user content.
    let text = ''
    try {
      text = (await response.text()).slice(0, 300)
    } catch {
      text = `${response.status} ${response.statusText}`.trim()
    }
    throw aiVendorErrorForStatus(response.status, text)
  }
  const body: unknown = await response.json()
  return { text: replyText(body), usage: usageOf(body) }
}

export function createGoogleAiVendor(deps: GoogleAiVendorDeps): AiVendor {
  return {
    id: 'google',
    model: deps.model,
    async complete(turns, opts = {}): Promise<AiCompletion> {
      try {
        return await callOnce(deps, turns, opts.signal)
      } catch (error) {
        // One server-side retry — on a vendor 5xx ONLY (task 2.2). Quota,
        // auth and network failures are not retried: the first two are
        // deterministic and a network failure already consumed the client's
        // patience.
        if (error instanceof AiVendorError && error.kind === 'provider') {
          try {
            return await callOnce(deps, turns, opts.signal)
          } catch (retryError) {
            throw retryError instanceof AiVendorError ? retryError : aiNetworkError(retryError)
          }
        }
        throw error
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* The OpenRouter vendor (decision-log 017 — THE route-A vendor)        */
/* ------------------------------------------------------------------ */

/**
 * The EU in-region endpoint (decision-log 017). Deliberately NOT an env
 * value: the residency guarantee lives in this hostname (`eu.openrouter.ai`
 * decrypts in the EU and routes only to European endpoints), so pinning it
 * in code is the safety feature — a mis-set env can never silently route
 * drafting payloads through the global endpoint.
 */
const OPENROUTER_EU_BASE = 'https://eu.openrouter.ai/api/v1'

export interface OpenRouterAiVendorDeps {
  apiKey: string
  /** The OpenRouter model id (decision-log 017 pins google/gemini-3.5-flash). */
  model: string
  /** Injectable fetch (tests). Default: the ambient fetch. */
  fetch?: AiVendorFetch
  /** The generation budget carried with every request (pricing.ts's default). */
  maxOutputTokens?: number
}

/** The OpenAI-compatible reply shape: choices[0].message.content + usage. */
function openAiReplyText(body: unknown): string {
  const choices = (body as { choices?: unknown } | null)?.choices
  if (!Array.isArray(choices)) return ''
  return (
    (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content != null &&
    typeof (choices[0] as { message?: { content?: unknown } }).message!.content === 'string'
      ? ((choices[0] as { message: { content: string } }).message.content)
      : ''
  )
}

/** The OpenAI-compatible usage block, or null when the response carried none (design decision 3). */
function openAiUsageOf(body: unknown): AiUsageReport | null {
  const usage = (body as { usage?: unknown } | null)?.usage
  if (typeof usage !== 'object' || usage === null) return null
  const inputTokens = (usage as { prompt_tokens?: unknown }).prompt_tokens
  const outputTokens = (usage as { completion_tokens?: unknown }).completion_tokens
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return null
  return { inputTokens, outputTokens }
}

/** One OpenRouter call; throws AiVendorError on every failure (errors.ts mapping). */
async function openRouterCallOnce(
  deps: OpenRouterAiVendorDeps,
  turns: readonly AiVendorTurn[],
  signal?: AbortSignal,
): Promise<AiCompletion> {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))
  let response: Response
  try {
    response = await doFetch(`${OPENROUTER_EU_BASE}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // The key travels in the Authorization HEADER only — never a URL,
        // so no error path can echo it.
        authorization: `Bearer ${deps.apiKey}`,
      },
      ...(signal !== undefined ? { signal } : {}),
      body: JSON.stringify({
        model: deps.model,
        messages: turns.map((turn) => ({ role: turn.role, content: turn.content })),
        max_tokens: deps.maxOutputTokens ?? 8192,
        // Decision-log 017's privacy pinning, ON EVERY REQUEST: route only
        // to Zero-Data-Retention endpoints and deny providers that store or
        // train on inputs. Living here (not at the caller) means no relay
        // change can ever send an unpinned request.
        provider: { zdr: true, data_collection: 'deny' },
      }),
    })
  } catch (error: unknown) {
    throw aiNetworkError(error)
  }
  if (!response.ok) {
    let text = ''
    try {
      text = (await response.text()).slice(0, 300)
    } catch {
      text = `${response.status} ${response.statusText}`.trim()
    }
    throw openRouterErrorForStatus(response.status, text)
  }
  const body: unknown = await response.json()
  return { text: openAiReplyText(body), usage: openAiUsageOf(body) }
}

/**
 * Maps one non-OK OpenRouter status (OpenAI-compatible error body):
 * 401/403/400 are OUR configuration problems (bad key, bad model id); 402
 * is the credits account running dry — a quota shape for the relay's
 * honest mapping; 429 is the provider rate limit.
 */
function openRouterErrorForStatus(status: number, text: string): AiVendorError {
  if (status === 400 || status === 401 || status === 403) {
    return new AiVendorError('auth', `The AI vendor rejected the request (${status}): ${text}`)
  }
  if (status === 402 || status === 429) {
    return new AiVendorError('quota', `The AI vendor quota was reached (${status}): ${text}`)
  }
  return new AiVendorError('provider', `The AI vendor request failed (${status}): ${text}`)
}

export function createOpenRouterAiVendor(deps: OpenRouterAiVendorDeps): AiVendor {
  return {
    id: 'openrouter',
    model: deps.model,
    async complete(turns, opts = {}): Promise<AiCompletion> {
      try {
        return await openRouterCallOnce(deps, turns, opts.signal)
      } catch (error) {
        // One server-side retry — on a vendor 5xx ONLY (task 2.2), same
        // rule as the Google adapter. Quota, auth and network failures are
        // not retried: the first two are deterministic and a network
        // failure already consumed the client's patience.
        if (error instanceof AiVendorError && error.kind === 'provider') {
          try {
            return await openRouterCallOnce(deps, turns, opts.signal)
          } catch (retryError) {
            throw retryError instanceof AiVendorError ? retryError : aiNetworkError(retryError)
          }
        }
        throw error
      }
    },
  }
}

/* ------------------------------------------------------------------ */
/* The scripted fake (every test + the e2e run)                         */
/* ------------------------------------------------------------------ */

export interface ScriptedAiVendorDeps {
  /** Answered in sequence; running dry is a loud test failure. */
  script: readonly string[]
  model?: string
}

/**
 * The fake vendor: returns the scripted answers in sequence and reports
 * deterministic fabricated usage (~4 chars/token over the prompt and the
 * answer) so the ledger math exercises real numbers in tests.
 */
export class ScriptedAiVendor implements AiVendor {
  readonly id = 'scripted' as const
  readonly model: string
  readonly #script: readonly string[]
  readonly #sent: AiVendorTurn[][] = []
  #nextIndex = 0

  constructor(deps: ScriptedAiVendorDeps) {
    this.#script = [...deps.script]
    this.model = deps.model ?? 'scripted-model'
  }

  /** How many scripted answers were consumed so far. */
  get calls(): number {
    return this.#nextIndex
  }

  /** Every turn list the vendor was asked to complete, in order. */
  get sentTurns(): readonly (readonly AiVendorTurn[])[] {
    return this.#sent
  }

  async complete(turns: readonly AiVendorTurn[]): Promise<AiCompletion> {
    this.#sent.push([...turns])
    const answer = this.#script[this.#nextIndex]
    if (answer === undefined) {
      throw new AiVendorError(
        'provider',
        `ScriptedAiVendor: script ran dry after ${this.#nextIndex} answer(s); extend the scripted answers`,
      )
    }
    this.#nextIndex += 1
    const promptChars = turns.reduce((sum, turn) => sum + turn.content.length, 0)
    return {
      text: answer,
      usage: {
        inputTokens: Math.ceil(promptChars / 4),
        outputTokens: Math.ceil(answer.length / 4),
      },
    }
  }
}
