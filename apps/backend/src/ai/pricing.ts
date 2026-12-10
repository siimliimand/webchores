/**
 * The hosted-AI price and cap math (add-hosted-ai-drafting design decision
 * 3): cost is computed BY US from the vendor's usage report and the prices
 * pinned in env (decision-log 016), and the per-row prices ride every
 * `ai_usage` row — so a later price change never rewrites history. All
 * amounts are integer micro-USD (1 cent = 10_000 µ$); a price given as
 * USD per million tokens IS a micro-USD-per-token amount (1 $/MTok =
 * 1 µ$/token), which keeps the arithmetic legible.
 */

/** The per-token prices a deployment pins in env (decision-log 016 values). */
export interface AiPrices {
  /** USD per million input tokens (e.g. 0.5). */
  inputUsdPerMtok: number
  /** USD per million output tokens (e.g. 3). */
  outputUsdPerMtok: number
}

/** Converts a USD-per-MTok price to the integer micro-USD-per-MTok form stored on each row. */
export function priceMicroUsdPerMtok(usdPerMtok: number): number {
  return Math.round(usdPerMtok * 1_000_000)
}

/** `cost = in_tokens × in_price + out_tokens × out_price`, rounded to whole micro-USD. */
export function computeCostMicroUsd(inputTokens: number, outputTokens: number, prices: AiPrices): number {
  const inputMicro = (inputTokens * priceMicroUsdPerMtok(prices.inputUsdPerMtok)) / 1_000_000
  const outputMicro = (outputTokens * priceMicroUsdPerMtok(prices.outputUsdPerMtok)) / 1_000_000
  return Math.round(inputMicro + outputMicro)
}

/** One hosted answer's generation budget — the same bound the request carries. */
export const AI_MAX_OUTPUT_TOKENS = 8192

/**
 * The worst-case cost estimate the monthly cap check adds on every call
 * (design decision 4: "the account's month-to-date cost plus a worst-case
 * estimate must be ≤ the monthly cap", so parallel calls cannot push an
 * account past its cap by more than the requests in flight). Input tokens
 * are estimated HIGH from the request's character count (3 chars/token is a
 * conservative floor for prose+JSON); output is the full generation budget.
 */
export function estimateWorstCaseMicroUsd(totalRequestChars: number, prices: AiPrices): number {
  const inputTokens = Math.ceil(Math.max(totalRequestChars, 1) / 3)
  return computeCostMicroUsd(inputTokens, AI_MAX_OUTPUT_TOKENS, prices)
}

/** When a monthly cap refusal lifts: the first instant of the next month (UTC). */
export function nextMonthStart(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
}
