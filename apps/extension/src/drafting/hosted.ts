/**
 * The hosted route-A provider (add-hosted-ai-drafting task 3.1, design
 * decision 1 — "relay, not agent"): a `DraftingProvider` whose SEND goes to
 * OUR BACKEND (`POST /api/v1/drafting/turn`, device-token bearer) instead
 * of to an AI vendor. The backend calls the vendor, enforces the caps and
 * the plan entitlement, and returns the raw answer text; the device parses
 * and validates it EXACTLY as on routes B and D (the same `processAnswer`).
 *
 * Route A is a provider swap by design (packages/drafting provider.ts):
 * from the drafting service's point of view this is route B with a
 * different transport — the turn list leaves, one answer comes back.
 *
 * Error mapping (the relay's refusal vocabulary → the panel's kinds):
 * - `402 { error: 'plan-required', entitlement: 'hostedAi' }` →
 *   `plan_required` (the panel shows the upgrade path);
 * - `429 { error: 'ai-cap', scope, resetsAt }` → `ai_cap` carrying the
 *   scope + reset instant (the panel names the cap, when it lifts, and the
 *   other routes);
 * - `503 { error: 'hosted-ai-off' }` → `provider` (the route is switched
 *   off server-side; the picker should have hidden the entry);
 * - `502 { error: 'ai-vendor', kind }` → the vendor's own mapped kind
 *   (network | quota | provider) — the drafting vocabulary, unchanged;
 * - fetch/TypeError → `network`.
 *
 * NO new permission is needed: the backend origin is the same one the
 * paired device already talks to (the proposal's impact note).
 */

import type { DraftingProvider, DraftingTurn } from '@bwa/drafting'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { isPairedSettings, loadSettings } from '../lib/stores'
import { DraftingApiError, networkError, type DraftingCapScope } from './errors'

/** The fetch seam (lib/backend.ts `FetchLike` shape); tests inject a fake. */
export type HostedFetch = (input: string, init?: RequestInit) => Promise<Response>

/** Why the session calls the relay — the ledger's purpose column. */
export type HostedPurpose = 'draft' | 'repair'

export interface HostedProviderDeps {
  /** Reads the stored device token at SEND time (an unpaired device sends nothing). */
  getToken: () => Promise<string | null>
  /** The backend origin (settings override or the default), read at SEND time. */
  backendUrl: string
  /** The device-local workflow id, sent as the relay's `workflowClientId`. */
  workflowClientId: string
  /** The drafting session's uuid — the ledger's session attribution. */
  sessionId: string
  /** draft | repair — repair arrives through add-repair-flow. */
  purpose: HostedPurpose
  /** Injectable fetch (tests). Default: the ambient fetch. */
  fetch?: HostedFetch
}

/** Reads one non-empty string field off a parsed JSON body; anything else is undefined. */
function readStringField(body: unknown, field: string): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const value = (body as Record<string, unknown>)[field]
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Parses the relay's 429 body into its cap scope + reset instant (defensive). */
function readCap(body: unknown): { scope: DraftingCapScope; resetsAt: string } | undefined {
  const scope = readStringField(body, 'scope')
  const resetsAt = readStringField(body, 'resetsAt')
  if (scope === 'workflow' || scope === 'month') {
    return resetsAt !== undefined ? { scope, resetsAt } : { scope, resetsAt: '' }
  }
  return undefined
}

export function createHostedProvider(deps: HostedProviderDeps): DraftingProvider {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))
  return {
    async send(turns: readonly DraftingTurn[]): Promise<string> {
      const token = await deps.getToken()
      if (token === null || token === '') {
        // Spec: "MUST send a request only for a paired account with the
        // hosted-AI entitlement" — an unpaired device refuses BEFORE any
        // request, and the panel answers with the upgrade path.
        throw new DraftingApiError('plan_required', 'Hosted AI drafting works with the paired Solo plan — pair this computer and choose a plan to use it.')
      }
      let response: Response
      try {
        response = await doFetch(`${deps.backendUrl.replace(/\/+$/, '')}/api/v1/drafting/turn`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            workflowClientId: deps.workflowClientId,
            purpose: deps.purpose,
            sessionId: deps.sessionId,
            turns: turns.map((turn) => ({ role: turn.role, content: turn.content })),
          }),
        })
      } catch (error: unknown) {
        throw networkError(error)
      }
      if (!response.ok) {
        const raw = await readBodyText(response)
        const text = errorTextFrom(raw, response)
        if (response.status === 402) {
          throw new DraftingApiError('plan_required', 'AI drafting through our hosted service needs the Solo plan.')
        }
        if (response.status === 429) {
          // The pinned cap answer: { error: 'ai-cap', scope, resetsAt }.
          const cap = readCap(parseJson(raw))
          throw new DraftingApiError(
            'ai_cap',
            cap?.scope === 'month'
              ? 'The hosted AI monthly limit for your account is reached.'
              : 'The hosted AI daily limit for this workflow is reached.',
            cap !== undefined && cap.resetsAt !== '' ? cap : undefined,
          )
        }
        if (response.status === 503) {
          throw new DraftingApiError('provider', 'Hosted AI drafting is switched off right now. Use your own API key or copy and paste instead.')
        }
        if (response.status === 502) {
          // { error: 'ai-vendor', kind: network | quota | provider, message }.
          const body = parseJson(raw)
          const vendorKind = readStringField(body, 'kind')
          const vendorMessage = readStringField(body, 'message') ?? text
          if (vendorKind === 'network' || vendorKind === 'quota' || vendorKind === 'provider') {
            throw new DraftingApiError(vendorKind, vendorMessage)
          }
          throw new DraftingApiError('provider', `The hosted AI request failed (502): ${text}`)
        }
        throw new DraftingApiError('provider', `The hosted AI request failed (${response.status}): ${text}`)
      }
      const body = parseJson(await readBodyText(response))
      const text = readStringField(body, 'text')
      if (text === undefined) {
        throw new DraftingApiError('provider', 'The hosted AI reply did not carry an answer.')
      }
      return text
    },
  }
}

/** Reads the body text once (defensively — a failed read answers the status line). */
async function readBodyText(response: Response): Promise<string> {
  try {
    return await response.text()
  } catch {
    return ''
  }
}

/** Parses a JSON body defensively: any parse failure or non-object → undefined. */
function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/**
 * The DEFAULT hosted provider factory (service.ts's default route-A path):
 * reads the pairing + backend origin from settings at send time and binds
 * the session's attribution. Tests inject scripted providers instead.
 */
export async function defaultHostedProvider(context: {
  workflowId: string
  sessionId: string
  purpose: HostedPurpose
}): Promise<DraftingProvider> {
  const settings = await loadSettings()
  return createHostedProvider({
    getToken: async () => (isPairedSettings(settings) ? (settings.deviceToken ?? null) : null),
    backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL,
    workflowClientId: context.workflowId,
    sessionId: context.sessionId,
    purpose: context.purpose,
  })
}

/** The relay's error text, truncated — the vendor's own message when present. */
function errorTextFrom(raw: string, response: Response): string {
  const parsed = parseJson(raw)
  const message =
    readStringField(parsed, 'message') ??
    (typeof parsed === 'object' && parsed !== null && typeof (parsed as { error?: unknown }).error === 'object'
      ? readStringField((parsed as { error: unknown }).error, 'message')
      : undefined)
  if (message !== undefined) return message.slice(0, 300)
  const trimmed = raw.trim()
  if (trimmed !== '') return trimmed.slice(0, 300)
  return `${response.status} ${response.statusText}`.trim()
}
