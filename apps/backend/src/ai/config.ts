import type { Env } from '../env.js'
import type { AiPrices } from './pricing.js'
import { priceMicroUsdPerMtok } from './pricing.js'
import { createGoogleAiVendor, createOpenRouterAiVendor, ScriptedAiVendor, type AiVendor } from './vendor.js'

/**
 * The env → route configuration (task 2.1): `AI_VENDOR` unset means the
 * hosted route is OFF — `buildAiVendorFromEnv` answers null, the relay
 * answers `503 hosted-ai-off`, and the heartbeat reports
 * `hostedAiAvailable: false` so the picker entry hides for everyone. The
 * scripted fake reads its answer sequence from `AI_SCRIPTED_ANSWERS` (a
 * JSON array of strings) so the e2e full-stack run can drive the REAL
 * server process without network.
 */

/** The caps and prices, read once per app build (env.ts validated them when AI_VENDOR is set). */
export interface AiRouteConfig {
  vendor: AiVendor
  prices: AiPrices
  /** The model and prices of building turns, when they differ from the above. */
  build?: { vendor: AiVendor; prices: AiPrices }
  /** The model and prices of a build turn that follows a failure, when one is set. */
  buildStrong?: { vendor: AiVendor; prices: AiPrices }
  /** Monthly hosted-AI cost cap per account, micro-USD. */
  monthlyCapMicroUsd: number
  /** Hosted attempts per workflow per rolling day. */
  workflowDailyAttempts: number
  /** Trial spend cap per account, micro-USD (decision-025 assumed value; add-guided-builder task 5.2). */
  trialCapMicroUsd: number
  /** Global trial spend cap per UTC day across ALL accounts, micro-USD. */
  trialDailyGlobalMicroUsd: number
  /** Hosted repairs of the trial workflow per UTC month. */
  trialRepairsPerMonth: number
  /** Guided turns (build-step/edit) per session. */
  guidedSessionMaxTurns: number
  /** Guided turns per workflow per rolling day (the backstop). */
  guidedWorkflowDailyTurns: number
}

/** Builds the route-A config, or null when the route is off (AI_VENDOR unset). */
export function buildAiRouteConfig(env: Env): AiRouteConfig | null {
  if (env.AI_VENDOR === undefined) return null
  // env.ts superRefine guarantees every field below when AI_VENDOR is set;
  // the explicit guards keep a hand-built Env honest.
  if (
    env.AI_API_KEY === undefined ||
    env.AI_MODEL === undefined ||
    env.AI_INPUT_USD_PER_MTOK === undefined ||
    env.AI_OUTPUT_USD_PER_MTOK === undefined ||
    env.AI_MONTHLY_CAP_USD === undefined ||
    env.AI_WORKFLOW_DAILY_ATTEMPTS === undefined
  ) {
    throw new Error('AI_VENDOR is set but the AI_* configuration is incomplete (AI_API_KEY, AI_MODEL, prices, caps)')
  }
  const prices = { inputUsdPerMtok: env.AI_INPUT_USD_PER_MTOK, outputUsdPerMtok: env.AI_OUTPUT_USD_PER_MTOK }
  const apiKey = env.AI_API_KEY
  const vendorFor = (model: string): AiVendor =>
    env.AI_VENDOR === 'scripted'
      ? new ScriptedAiVendor({
          script: parseScriptedAnswers(apiKey),
          model,
        })
      : env.AI_VENDOR === 'openrouter'
        ? createOpenRouterAiVendor({ apiKey, model })
        : createGoogleAiVendor({ apiKey, model })
  const build =
    env.AI_BUILD_MODEL !== undefined && env.AI_BUILD_INPUT_USD_PER_MTOK !== undefined && env.AI_BUILD_OUTPUT_USD_PER_MTOK !== undefined
      ? {
          vendor: vendorFor(env.AI_BUILD_MODEL),
          prices: { inputUsdPerMtok: env.AI_BUILD_INPUT_USD_PER_MTOK, outputUsdPerMtok: env.AI_BUILD_OUTPUT_USD_PER_MTOK },
        }
      : undefined
  const buildStrong =
    env.AI_BUILD_STRONG_MODEL !== undefined && env.AI_BUILD_STRONG_INPUT_USD_PER_MTOK !== undefined && env.AI_BUILD_STRONG_OUTPUT_USD_PER_MTOK !== undefined
      ? {
          vendor: vendorFor(env.AI_BUILD_STRONG_MODEL),
          prices: { inputUsdPerMtok: env.AI_BUILD_STRONG_INPUT_USD_PER_MTOK, outputUsdPerMtok: env.AI_BUILD_STRONG_OUTPUT_USD_PER_MTOK },
        }
      : undefined
  return {
    vendor: vendorFor(env.AI_MODEL),
    prices,
    ...(build !== undefined ? { build } : {}),
    ...(buildStrong !== undefined ? { buildStrong } : {}),
    monthlyCapMicroUsd: Math.round(env.AI_MONTHLY_CAP_USD * 1_000_000),
    workflowDailyAttempts: env.AI_WORKFLOW_DAILY_ATTEMPTS,
    // The trial caps (env defaults — decision-025 assumed values).
    trialCapMicroUsd: Math.round(env.AI_TRIAL_CAP_USD * 1_000_000),
    trialDailyGlobalMicroUsd: Math.round(env.AI_TRIAL_DAILY_GLOBAL_USD * 1_000_000),
    trialRepairsPerMonth: env.AI_TRIAL_REPAIRS_PER_MONTH,
    guidedSessionMaxTurns: env.AI_GUIDED_SESSION_MAX_TURNS,
    guidedWorkflowDailyTurns: env.AI_GUIDED_WORKFLOW_DAILY_TURNS,
  }
}

/**
 * The scripted vendor's answer sequence. For the e2e the "API key" slot
 * carries the JSON array of answers (`AI_SCRIPTED_ANSWERS='["<answer>", …]'`)
 * — reusing the required field keeps the e2e env to the documented six AI_*
 * names. A plain string is treated as a one-answer script.
 */
function parseScriptedAnswers(raw: string): string[] {
  const trimmed = raw.trim()
  if (trimmed.startsWith('[')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (error) {
      throw new Error(`AI_SCRIPTED_ANSWERS (as AI_API_KEY) is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
      throw new Error('AI_SCRIPTED_ANSWERS (as AI_API_KEY) must be a JSON array of strings')
    }
    return parsed as string[]
  }
  return [raw]
}

/** Re-exported for the operator report's per-row price columns. */
export { priceMicroUsdPerMtok }
