/**
 * The provider usage seam (add-guided-builder task 6.1): the CORE
 * `DraftingProvider` interface stays text-only (packages/drafting
 * provider.ts — "a provider only moves text", untouched), so the
 * extension's own-key providers expose the LAST send's usage OUT OF BAND
 * on the returned object. The builder session reads `model` and
 * `lastUsage` off this shape after `send` resolves and records the device
 * usage row (builder/usage.ts); every other caller and test keeps working
 * unchanged, because both extras are optional — any `DraftingProvider`
 * (including the scripted test fakes) satisfies this interface.
 */

import type { DraftingProvider } from '@bwa/drafting'

/** One send's token counts as the provider's API reported them. */
export interface ProviderUsage {
  /** null when the response carried no usage data (honest, never guessed). */
  inputTokens: number | null
  outputTokens: number | null
}

/** A `DraftingProvider` that also exposes who it talks to and its last send's usage. */
export interface DraftingProviderWithUsage extends DraftingProvider {
  /** The model id every send goes to; undefined when the device does not pin one (the hosted relay picks server-side). */
  readonly model?: string | undefined
  /** The most recent successful send's usage; undefined before the first send. */
  lastUsage?: ProviderUsage | undefined
}
