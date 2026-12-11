/**
 * The key-test seam (add-guided-builder task 4.4's test button): the
 * background's `drafting-test-key` handler logic, extracted so it is
 * testable in plain Node (background.ts is the chrome entrypoint — the
 * repair/attempts module pattern).
 *
 * The flow is deliberately minimal and honest:
 * 1. read the STORED key entry for the provider (keys.ts) — none → a plain
 *    refusal, no network call, nothing else;
 * 2. make ONE minimal live call through the provider's probe
 *    (`testAnthropicKey` / `testGoogleKey` — 1-token requests, the key in a
 *    request HEADER only) with a 15-second deadline;
 * 3. resolve `{ ok: true, model }` or the mapped `DraftingApiError` message.
 *
 * NOTHING IS STORED and NOTHING IS LOGGED here: the key never reaches the
 * reply, an error message (it rides a header, pinned by both providers'
 * tests) or this module's output in any other way. The 15s deadline is the
 * task's contract — a hanging probe must not hold the panel's Send.
 */

import type { DraftingProviderId } from '@bwa/drafting'
import { testAnthropicKey, type DraftingFetch } from './anthropic'
import { testGoogleKey } from './google'
import type { DraftingKeyEntry } from './keys'

/** How long the minimal probe may take before it reports an honest timeout. */
export const TEST_KEY_TIMEOUT_MS = 15_000

/** The handler's outcome: the tested model, or the honest failure text. */
export type TestKeyResult = { ok: true; model: string } | { ok: false; error: string }

export interface TestKeyDeps {
  /** The stored key entry for the provider, or undefined when none exists. */
  loadKey: (provider: DraftingProviderId) => Promise<DraftingKeyEntry | undefined>
  /** Injectable fetch (tests script the provider's HTTP answers). */
  fetch?: DraftingFetch
  /** Injectable deadline (tests); default `TEST_KEY_TIMEOUT_MS`. */
  timeoutMs?: number
}

export async function testDraftingKey(provider: DraftingProviderId, model: string, deps: TestKeyDeps): Promise<TestKeyResult> {
  const entry = await deps.loadKey(provider)
  if (entry === undefined) {
    return { ok: false, error: `No ${provider} API key is stored — add one in the drafting settings first.` }
  }
  const input = { apiKey: entry.apiKey, model, ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}), timeoutMs: deps.timeoutMs ?? TEST_KEY_TIMEOUT_MS }
  try {
    await (provider === 'anthropic' ? testAnthropicKey(input) : testGoogleKey(input))
    return { ok: true, model }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
