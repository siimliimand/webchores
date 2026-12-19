import type { DeviceSettings } from '../lib/stores'
import type { DraftingKeyStore, DraftingProviderId } from './keys'

/** Which AI builds and repairs: ours, or one of the user's own keys (add-ai-led-building 3.1). */
export type AiChoice = 'hosted' | DraftingProviderId

const PROVIDERS: readonly DraftingProviderId[] = ['anthropic', 'google']

/**
 * The AI a session uses, without asking. Ours by default. Someone who already
 * had a key before there was a choice keeps their key; once they chose, their
 * choice stands. A chosen key that was removed falls back to ours.
 */
export function resolveAiChoice(settings: Pick<DeviceSettings, 'aiChoice'>, keys: DraftingKeyStore): AiChoice {
  const chosen = settings.aiChoice
  if (chosen === 'hosted') return 'hosted'
  if (chosen !== undefined) return keys[chosen] !== undefined ? chosen : 'hosted'
  return PROVIDERS.find((provider) => keys[provider] !== undefined) ?? 'hosted'
}
