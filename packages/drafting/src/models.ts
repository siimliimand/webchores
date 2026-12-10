/**
 * The tested-model lists (design.md decision 5): constants in this package.
 * Route B shows the model in use in the panel; any other model id still
 * works but carries an untested-model warning. Aliases (not dated
 * snapshots), exact match.
 *
 * The route-B provider ids (design.md decision 5 + decision-log 013):
 * Anthropic first (documents browser calls through an opt-in header), then
 * Google (Generative Language API — browser calls permitted, decision-log
 * 013). OpenAI is deliberately absent: its chat-completion 401s are not
 * CORS-readable, so it is not a documented browser-call provider (013).
 */
export type DraftingProviderId = 'anthropic' | 'google'

/**
 * Current as of 2026-12 against the Anthropic model catalog: the older
 * `claude-sonnet-4-5` style ids retired in late 2026, so the list carries
 * the active aliases — sonnet for the balanced default, opus for the
 * hardest portals, haiku for cheap drafts.
 */
export const TESTED_ANTHROPIC_MODELS: readonly string[] = [
  'claude-sonnet-5-5',
  'claude-opus-5-5',
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-5-5',
  'claude-haiku-4-5',
]

/**
 * Current as of 2026-12 against the Gemini API catalog (decision-log 013
 * permitted this provider): flash-class aliases for the balanced default and
 * cheap drafts, `gemini-3.8-flash` for the hardest portals (it replaced the
 * retired `gemini-2.5-pro` alias). Only stable aliases — no dated `-preview`
 * snapshots.
 */
export const TESTED_GOOGLE_MODELS: readonly string[] = [
  'gemini-3.5-flash',
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
]

/** True when the exact model id is on the tested list for the provider. */
export function isTestedModel(provider: DraftingProviderId, model: string): boolean {
  if (provider === 'anthropic') return TESTED_ANTHROPIC_MODELS.includes(model)
  return TESTED_GOOGLE_MODELS.includes(model)
}
