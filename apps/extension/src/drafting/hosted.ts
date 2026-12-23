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
 *
 * Task 6.1: when the session carries an outline's SIZE (entries + JSON
 * characters — counts only), the relay body gains the additive
 * `outlineEntries`/`outlineChars` ledger attribution (the backend schema
 * accepts both optionally; the row insert's persistence is the backend
 * slice's follow-up). The response carries the answer text only, so the
 * device's own usage row records null tokens/cost for hosted calls — the
 * server's ledger owns them.
 */

import type { DraftingProvider, DraftingTurn } from '@bwa/drafting'
import { DEFAULT_BACKEND_URL } from '../lib/config'
import { isPairedSettings, loadSettings } from '../lib/stores'
import type { BuilderUsageOutline } from '../builder/usage'
import { DraftingApiError, networkError, type DraftingCapScope } from './errors'

/** The fetch seam (lib/backend.ts `FetchLike` shape); tests inject a fake. */
export type HostedFetch = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Why the session calls the relay — the ledger's purpose column.
 * add-guided-builder (decision 9): a guided session sends EVERY model turn as
 * `build-step`; a guided EDIT session sends its turns as `edit`.
 */
export type HostedPurpose = 'draft' | 'repair' | 'build-step' | 'edit'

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
  /**
   * Task 6.1: the CURRENT outline's size (entries + JSON characters —
   * counts only, never the entries), sent as the relay body's
   * `outlineEntries`/`outlineChars` ledger attribution. Absent → the fields
   * are omitted (old backends' strictObject body stays valid, and a
   * pre-outline send carries nothing to report).
   */
  outline?: BuilderUsageOutline | null
  /** The turn follows a failure. Sent only then, so that a backend without the field answers the others. */
  afterFailure?: boolean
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

/** The scope-less cap payload (`429 trial-capacity`): just the reset instant. */
function readCapless(body: unknown): { resetsAt: string } | undefined {
  const resetsAt = readStringField(body, 'resetsAt')
  return resetsAt !== undefined ? { resetsAt } : undefined
}

export function createHostedProvider(deps: HostedProviderDeps): DraftingProvider {
  const doFetch = deps.fetch ?? ((input: string, init?: RequestInit) => globalThis.fetch(input, init))
  return {
    async send(turns: readonly DraftingTurn[]): Promise<string> {
      const token = await deps.getToken()
      if (token === null || token === '') {
        // Spec: "MUST send a request only for a paired account with the
        // hosted-AI entitlement" — an unconnected device refuses BEFORE any
        // request, and the panel offers to connect an account.
        throw new DraftingApiError('not_connected', 'Connect a free account to use the AI. Nothing was sent.')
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
            // Task 6.1's ledger attribution — counts only (builder/usage.ts);
            // omitted when the session has no outline yet.
            ...(deps.outline !== undefined && deps.outline !== null
              ? { outlineEntries: deps.outline.entries, outlineChars: deps.outline.chars }
              : {}),
            ...(deps.afterFailure === true ? { afterFailure: true } : {}),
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
          // The relay's two cap answers: the pinned `{ error: 'ai-cap',
          // scope, resetsAt }` per-account/workflow caps, and the GLOBAL
          // daily trial cap `{ error: 'trial-capacity', resetsAt }`
          // (add-guided-builder decision 9 — the panel offers the own-key
          // route either way).
          const body = parseJson(raw)
          const trial = readStringField(body, 'error') === 'trial-capacity' ? readCapless(body) : undefined
          if (trial !== undefined) {
            throw new DraftingApiError('trial_capacity', 'The hosted AI trial cap for your account is reached (the global daily trial limit).', trial)
          }
          // The guided session's turn cap (decision-log 027): no reset — a new
          // session starts a new count, so no cap/reset fields ride it.
          if (readStringField(body, 'scope') === 'session') {
            throw new DraftingApiError('ai_cap', 'This build session used all its AI turns. The confirmed steps are kept — start a new session to continue.')
          }
          const cap = readCap(body)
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
  /** Task 6.1: the current outline's size for the relay body (see HostedProviderDeps). */
  outline?: BuilderUsageOutline | null
  afterFailure?: boolean
}): Promise<DraftingProvider> {
  const settings = await loadSettings()
  return createHostedProvider({
    getToken: async () => (isPairedSettings(settings) ? (settings.deviceToken ?? null) : null),
    backendUrl: settings.backendUrl ?? DEFAULT_BACKEND_URL,
    workflowClientId: context.workflowId,
    sessionId: context.sessionId,
    purpose: context.purpose,
    ...(context.outline !== undefined ? { outline: context.outline } : {}),
    ...(context.afterFailure === true ? { afterFailure: true } : {}),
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
  // An HTML body is a proxy's error page (Cloudflare replaces the relay's
  // JSON on 5xx) — markup is useless to the user, the status says it all.
  if (/^<(!doctype|html)/i.test(trimmed)) {
    return `the server answered ${response.status} without details — the service may be restarting or the AI vendor failed; try again in a minute`
  }
  if (trimmed !== '') return trimmed.slice(0, 300)
  return `${response.status} ${response.statusText}`.trim()
}
