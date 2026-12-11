/**
 * The guided builder's per-call AI usage store (add-guided-builder task 6.1,
 * the DEVICE half): one append-only row per builder AI send on the device,
 * the ratings store's shape (stores.ts: append, newest last, capped) over
 * ONE storage key behind the injected `StorageDriver` seam. The SERVER
 * ledger (`ai_usage`) already records the hosted route's calls; this store
 * is where the OWN-KEY route records the same — the spec: "Own-key calls
 * MUST record the same on the device" — plus the debug totals the panel
 * reads through `builder-get-usage`.
 *
 * WHAT A ROW RECORDS: attribution (purpose, session uuid, step index), the
 * route (own-key | hosted), provider/model, the token counts, the cost and
 * the outline's entry/character counts — COUNTS AND SIZES ONLY. PRIVACY
 * (the same shape as the server ledger's no-content rule): no prompt or
 * answer text, no page content, no outline text — an outline row carries
 * how MANY entries and how MANY JSON characters the model was given (the
 * same number the frame's ~24k cap counts), never the entries themselves.
 *
 * HOSTED vs OWN-KEY (the documented choice): a hosted call's tokens and
 * cost are owned by the server (its relay response carries the answer text
 * only), so hosted rows record null tokens/cost while still carrying
 * purpose/session/stepIndex/outline size — the panel can show session
 * totals consistently across routes, and the server's ledger stays the
 * single source of hosted cost. Own-key rows carry the provider's reported
 * usage and an INFORMATIVE cost from the price table below; it never
 * leaves the device and is never authoritative.
 *
 * QUOTA (the ratings store's cap thinking): one key would otherwise grow
 * with every session on a long-lived device, so the store keeps the newest
 * `BUILDER_USAGE_LIMIT` rows and drops the oldest — a debug store, not an
 * audit log. A row is written AFTER the send settles (success or provider
 * failure; a failure records null usage — the attempt still consumed
 * budget), outside the session store's lock (builder/store.ts): the usage
 * write failing must never fail the session itself.
 */

import { STORAGE_KEYS } from '../lib/stores'
import { getStorageDriver } from '../lib/storage'

/** Why one AI call was made (the server ledger's purpose vocabulary). */
export type BuilderUsagePurpose = 'build-step' | 'edit' | 'draft' | 'repair'

/** Which transport carried the call: the user's own provider key or our relay. */
export type BuilderUsageRoute = 'own-key' | 'hosted'

/** The outline's size as the model saw it: entries + JSON characters. */
export interface BuilderUsageOutline {
  entries: number
  chars: number
}

/** One builder AI send's usage row (counts and sizes only — see above). */
export interface BuilderUsageRow {
  /** When the send settled (ISO). */
  at: string
  purpose: BuilderUsagePurpose
  route: BuilderUsageRoute
  /** 'anthropic' | 'google' | 'hosted' (the builder's route vocabulary). */
  provider: string
  /** The model id the provider sent to; null when the device does not know it (hosted picks server-side). */
  model: string | null
  /** The builder session's uuid — the per-session filter and the server ledger's attribution. */
  sessionId: string
  /** The step under construction when the send happened (confirmed steps + 1). */
  stepIndex: number
  /** The provider's reported token counts; null = unknown (hosted, or the response carried none). */
  inputTokens: number | null
  outputTokens: number | null
  /** Micro-USD; own-key rows only (the price table below), null on hosted rows and unknown prices. */
  costMicroUsd: number | null
  /** The outline's size as the model saw it (0 before the first outline). */
  outlineEntries: number
  outlineChars: number
}

/** The totals one reply sums over its rows (null tokens count as 0). */
export interface BuilderUsageTotals {
  calls: number
  inputTokens: number
  outputTokens: number
  costMicroUsd: number
}

/* ------------------------------------------------------------------ */
/* Own-key price table (informative)                                   */
/* ------------------------------------------------------------------ */

/** One model's prices, USD per million tokens (1 $/MTok = 1 µ$/token). */
interface ModelPrices {
  inputUsdPerMtok: number
  outputUsdPerMtok: number
}

/**
 * The device-side per-Mtok prices for the own-key routes (the tested-model
 * lists in packages/drafting models.ts). INFORMATIVE ONLY: the host bills
 * the user's own account, so these numbers exist to make the debug totals
 * legible, never as a charge. `gemini-3.5-flash` is the hosted pin too
 * (decision-log 017), so hosted and own-key totals agree on that model. A
 * model missing from the table costs `null` — no guess, ever. Update this
 * table with the vendors' price pages when the tested lists move.
 */
const OWN_KEY_PRICES: Record<string, ModelPrices> = {
  'claude-sonnet-5-5': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 },
  'claude-opus-5-5': { inputUsdPerMtok: 5, outputUsdPerMtok: 25 },
  'claude-sonnet-5': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 },
  'claude-sonnet-4-6': { inputUsdPerMtok: 3, outputUsdPerMtok: 15 },
  'claude-haiku-5-5': { inputUsdPerMtok: 1, outputUsdPerMtok: 5 },
  'claude-haiku-4-5': { inputUsdPerMtok: 1, outputUsdPerMtok: 5 },
  'gemini-3.5-flash': { inputUsdPerMtok: 0.5, outputUsdPerMtok: 3 },
  'gemini-3.8-flash': { inputUsdPerMtok: 1, outputUsdPerMtok: 5 },
  'gemini-3.5-flash-lite': { inputUsdPerMtok: 0.2, outputUsdPerMtok: 1 },
  'gemini-3.1-flash-lite': { inputUsdPerMtok: 0.2, outputUsdPerMtok: 1 },
}

/**
 * The informative own-key cost: `in × in-price + out × out-price` rounded
 * to whole micro-USD — the backend pricing.ts formula over the table above
 * (a USD-per-MTok price IS a micro-USD-per-token amount, so tokens × price
 * lands in µ$ directly). Null when the tokens are unknown or the model is
 * not in the table.
 */
export function ownKeyCostMicroUsd(provider: string, model: string | null, inputTokens: number | null, outputTokens: number | null): number | null {
  if (model === null || inputTokens === null || outputTokens === null) return null
  if (provider !== 'anthropic' && provider !== 'google') return null
  const prices = OWN_KEY_PRICES[model]
  if (prices === undefined) return null
  return Math.round(inputTokens * prices.inputUsdPerMtok + outputTokens * prices.outputUsdPerMtok)
}

/* ------------------------------------------------------------------ */
/* The store                                                           */
/* ------------------------------------------------------------------ */

/** The store keeps the newest 500 rows (a debug store, not an audit log). */
export const BUILDER_USAGE_LIMIT = 500

/* Mutex (local — stores.ts's lock is private there; builder/store.ts pattern). */
const locks = new Map<string, Promise<unknown>>()

function withStoreLock<T>(key: string, mutate: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(mutate, mutate)
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

/** Every stored row, oldest first. */
export async function loadBuilderUsage(): Promise<BuilderUsageRow[]> {
  return (await getStorageDriver().get<BuilderUsageRow[]>(STORAGE_KEYS.builderUsage)) ?? []
}

/** One session's rows, oldest first (the panel's per-session filter). */
export async function builderUsageForSession(sessionId: string): Promise<BuilderUsageRow[]> {
  return (await loadBuilderUsage()).filter((row) => row.sessionId === sessionId)
}

/**
 * Appends one row and caps the store at the newest `BUILDER_USAGE_LIMIT`
 * (the ratings store's `slice(-LIMIT)` rule). Runs under the key's lock so
 * two near-simultaneous sends can never drop each other's rows between the
 * read and the write.
 */
export async function recordBuilderUsage(row: BuilderUsageRow): Promise<void> {
  await withStoreLock(STORAGE_KEYS.builderUsage, async () => {
    const rows = await loadBuilderUsage()
    rows.push(row)
    await getStorageDriver().set(STORAGE_KEYS.builderUsage, rows.slice(-BUILDER_USAGE_LIMIT))
  })
}

/**
 * Sums the given rows (all stored rows when omitted). Null tokens count as
 * 0 — a hosted row contributes a call but no tokens/cost, which is exactly
 * the honest split: the device knows the call happened, the server owns
 * what it cost.
 */
export function builderUsageTotals(rows: BuilderUsageRow[] = []): BuilderUsageTotals {
  let inputTokens = 0
  let outputTokens = 0
  let costMicroUsd = 0
  for (const row of rows) {
    inputTokens += row.inputTokens ?? 0
    outputTokens += row.outputTokens ?? 0
    costMicroUsd += row.costMicroUsd ?? 0
  }
  return { calls: rows.length, inputTokens, outputTokens, costMicroUsd }
}
