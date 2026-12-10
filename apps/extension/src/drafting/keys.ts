/**
 * The route-B key store (task 2.2/2.3, design.md decision 5).
 *
 * API keys live under DEDICATED chrome.storage.local keys behind the
 * injected `StorageDriver` seam (lib/storage.ts) — same pattern as
 * recorder/store.ts and lib/stores.ts, unit-tested in plain Node against
 * `MemoryDriver`. They are NEVER merged into `settings` or any store the
 * backup / export / uninstall builders read:
 *
 * - `draftingKeys` — provider → { apiKey, model, addedAt }. The backup
 *   payload is built ONLY from the `workflows` store (host/backup-sync.ts
 *   `buildBackupPayload`), the export path replies with the stored VERSION
 *   DOC verbatim (lib/stores.ts `resolveExportVersion`), and the uninstall
 *   URL carries only the pairing token (lib/uninstall.ts) — none of the
 *   three can ever see this key. The exclusion is pinned by one test per
 *   builder (drafting/keys-exclusion.test.ts).
 * - `draftingDisclosure` — the own-AI disclosure marker (privacy-compliance
 *   spec "The user's AI provider is disclosed as their choice"): a
 *   drafting-owned field, NOT a DeviceSettings field, so the settings shape
 *   stays untouched.
 *
 * The session/attempt stores (`draftingSessions`, `draftingAttempts`) live
 * in drafting/attempts.ts; this module owns keys + disclosure only.
 */

import type { DraftingProviderId } from '@bwa/drafting'
import { getStorageDriver } from '../lib/storage'

export type { DraftingProviderId }

/** Storage keys owned by drafting (chrome.storage.local). DEVICE-ONLY. */
export const DRAFTING_STORAGE_KEYS = {
  /** DraftingProviderId → the stored key entry. NEVER read by backup/export/uninstall. */
  draftingKeys: 'draftingKeys',
  /** The one-time own-AI disclosure marker (task 5.2 shows it once per device). */
  draftingDisclosure: 'draftingDisclosure',
  /**
   * The one-time HOSTED disclosure marker (add-hosted-ai-drafting task
   * 3.2): the route-A first-use disclosure (our server + our subprocessor)
   * is a DIFFERENT fact from the own-AI one, so it carries its own marker —
   * a user who only ever drafts hosted still sees their own disclosure, and
   * vice versa.
   */
  draftingHostedDisclosure: 'draftingHostedDisclosure',
} as const

/**
 * The provider API origins as chrome.permissions match patterns: requested
 * when the key is ADDED and released when it is REMOVED (one action, design
 * decision 5 / privacy-compliance spec "Remove key"). `optional_host_permissions`
 * declares both schemes, so these are add-time requests — no install-time
 * warning change (design.md migration plan).
 */
export const PROVIDER_ORIGINS: Record<DraftingProviderId, string> = {
  anthropic: 'https://api.anthropic.com/*',
  google: 'https://generativelanguage.googleapis.com/*',
}

/** One stored provider key (the panel shows the model in use, design decision 5). */
export interface DraftingKeyEntry {
  apiKey: string
  model: string
  /** ISO moment the key was added (or last replaced). */
  addedAt: string
}

/** DraftingProviderId → entry; absent providers read undefined. */
export type DraftingKeyStore = Partial<Record<DraftingProviderId, DraftingKeyEntry>>

/* ------------------------------------------------------------------ */
/* Mutex (local to this module — stores.ts's lock is private there,    */
/* exactly like recorder/store.ts's local reimplementation)            */
/* ------------------------------------------------------------------ */

const locks = new Map<string, Promise<unknown>>()

/**
 * Serialise mutations of one storage key: each closure runs only after the
 * previous one settled (resolved OR rejected). The stored tail swallows
 * rejections so the chain never stalls or raises unhandled rejections.
 */
function withStoreLock<T>(key: string, mutate: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(mutate, mutate)
  locks.set(
    key,
    next.catch(() => undefined),
  )
  return next
}

/* ------------------------------------------------------------------ */
/* Keys                                                                */
/* ------------------------------------------------------------------ */

/** The whole key store (both providers; absent entries read undefined). */
export async function loadDraftingKeys(): Promise<DraftingKeyStore> {
  return (await getStorageDriver().get<DraftingKeyStore>(DRAFTING_STORAGE_KEYS.draftingKeys)) ?? {}
}

/** One provider's key entry, or undefined when none is stored. */
export async function getDraftingKey(provider: DraftingProviderId): Promise<DraftingKeyEntry | undefined> {
  return (await loadDraftingKeys())[provider]
}

/** Upsert one provider's key entry (locked; the whole record is rewritten). */
export async function saveDraftingKey(provider: DraftingProviderId, entry: { apiKey: string; model: string }): Promise<void> {
  await withStoreLock(DRAFTING_STORAGE_KEYS.draftingKeys, async () => {
    const store = await loadDraftingKeys()
    store[provider] = { apiKey: entry.apiKey, model: entry.model, addedAt: new Date().toISOString() }
    await getStorageDriver().set(DRAFTING_STORAGE_KEYS.draftingKeys, store)
  })
}

/** Remove one provider's key entry (locked). Absent entries are a no-op. */
export async function removeDraftingKey(provider: DraftingProviderId): Promise<void> {
  await withStoreLock(DRAFTING_STORAGE_KEYS.draftingKeys, async () => {
    const store = await loadDraftingKeys()
    if (!(provider in store) || store[provider] === undefined) return
    delete store[provider]
    await getStorageDriver().set(DRAFTING_STORAGE_KEYS.draftingKeys, store)
  })
}

/* ------------------------------------------------------------------ */
/* Own-AI disclosure marker (privacy-compliance spec)                  */
/* ------------------------------------------------------------------ */

/** True once the user acknowledged the own-AI disclosure (task 5.2). */
export async function loadDraftingDisclosureSeen(): Promise<boolean> {
  const marker = await getStorageDriver().get<{ seenAt: string }>(DRAFTING_STORAGE_KEYS.draftingDisclosure)
  return marker !== undefined
}

/** Persist the disclosure acknowledgement (called by `drafting-ack-disclosure`). */
export async function markDraftingDisclosureSeen(): Promise<void> {
  await withStoreLock(DRAFTING_STORAGE_KEYS.draftingDisclosure, () =>
    getStorageDriver().set(DRAFTING_STORAGE_KEYS.draftingDisclosure, { seenAt: new Date().toISOString() }),
  )
}

/* ------------------------------------------------------------------ */
/* Hosted disclosure marker (add-hosted-ai-drafting task 3.2)          */
/* ------------------------------------------------------------------ */

/** True once the user acknowledged the route-A first-use disclosure. */
export async function loadDraftingHostedDisclosureSeen(): Promise<boolean> {
  const marker = await getStorageDriver().get<{ seenAt: string }>(DRAFTING_STORAGE_KEYS.draftingHostedDisclosure)
  return marker !== undefined
}

/** Persist the hosted disclosure acknowledgement (called by `drafting-ack-hosted-disclosure`). */
export async function markDraftingHostedDisclosureSeen(): Promise<void> {
  await withStoreLock(DRAFTING_STORAGE_KEYS.draftingHostedDisclosure, () =>
    getStorageDriver().set(DRAFTING_STORAGE_KEYS.draftingHostedDisclosure, { seenAt: new Date().toISOString() }),
  )
}
