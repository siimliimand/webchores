/**
 * The onboarding state keys (task 1.1 of add-onboarding, design.md
 * decisions 1 and 4).
 *
 * Two DEDICATED chrome.storage.local keys behind the injected `StorageDriver`
 * seam (lib/storage.ts) — the same pattern as drafting/keys.ts, unit-tested
 * in plain Node against `MemoryDriver`. They are NEVER merged into `settings`
 * or any store the backup / export / uninstall builders read, because
 * onboarding progress is per device:
 *
 * - `onboardingSeenAt` — `{ seenAt: <ISO> }` once the first-run guide is
 *   finished or skipped (decision 4: the guide shows while this is absent,
 *   and Help reopens it either way). Reinstalling resets it, which is
 *   correct for a per-device marker.
 * - `singleSessionNoteShown` — workflowId → ISO moment the single-session
 *   note was shown on the approval screen (decision 4: once per workflow id).
 *
 * The backup payload is built ONLY from the `workflows` store
 * (host/backup-sync.ts `buildBackupPayload`), the export path replies with
 * the stored VERSION DOC verbatim (lib/stores.ts `resolveExportVersion`),
 * and the uninstall URL carries only the pairing token (lib/uninstall.ts) —
 * none of the three can ever see these keys. The exclusion is pinned by one
 * test per builder (onboarding/state-exclusion.test.ts).
 */

import { getStorageDriver } from '../lib/storage'

/** Storage keys owned by onboarding (chrome.storage.local). DEVICE-ONLY. */
export const ONBOARDING_STORAGE_KEYS = {
  /** The first-run guide's seen marker. NEVER read by backup/export/uninstall. */
  onboardingSeenAt: 'onboardingSeenAt',
  /** workflowId → ISO moment the single-session note was shown. NEVER read by backup/export/uninstall. */
  singleSessionNoteShown: 'singleSessionNoteShown',
} as const

/* ------------------------------------------------------------------ */
/* Mutex (local to this module — stores.ts's lock is private there,    */
/* exactly like drafting/keys.ts's local reimplementation)             */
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
/* The guide's seen marker (decision 4: shown while absent)            */
/* ------------------------------------------------------------------ */

/** The ISO moment the guide was finished or skipped, or undefined while it is still unseen. */
export async function loadOnboardingSeen(): Promise<string | undefined> {
  const marker = await getStorageDriver().get<{ seenAt: string }>(ONBOARDING_STORAGE_KEYS.onboardingSeenAt)
  return marker?.seenAt
}

/** Persist the guide's seen marker (the finish or skip click, decision 4). */
export async function markOnboardingSeen(): Promise<void> {
  await withStoreLock(ONBOARDING_STORAGE_KEYS.onboardingSeenAt, () =>
    getStorageDriver().set(ONBOARDING_STORAGE_KEYS.onboardingSeenAt, { seenAt: new Date().toISOString() }),
  )
}

/* ------------------------------------------------------------------ */
/* The single-session note, once per workflow (decision 4)             */
/* ------------------------------------------------------------------ */

/** workflowId → ISO moment the note was shown; absent ids read unshown. */
export type SingleSessionNoteShown = Record<string, string>

/** The whole shown-map (the approval view reads `isSingleSessionNoteShown`, not this). */
export async function loadSingleSessionNoteShown(): Promise<SingleSessionNoteShown> {
  return (
    (await getStorageDriver().get<SingleSessionNoteShown>(ONBOARDING_STORAGE_KEYS.singleSessionNoteShown)) ?? {}
  )
}

/** True once the note has been shown for this workflow id (once per workflow, decision 4). */
export async function isSingleSessionNoteShown(workflowId: string): Promise<boolean> {
  return (await loadSingleSessionNoteShown())[workflowId] !== undefined
}

/**
 * Record the note as shown for one workflow id (locked). Only the FIRST call
 * per id writes — the map is checked before the set, so the "once per
 * workflow" contract holds even under concurrent approvals.
 */
export async function markSingleSessionNoteShown(workflowId: string): Promise<void> {
  await withStoreLock(ONBOARDING_STORAGE_KEYS.singleSessionNoteShown, async () => {
    const shown = await loadSingleSessionNoteShown()
    if (shown[workflowId] !== undefined) return
    shown[workflowId] = new Date().toISOString()
    await getStorageDriver().set(ONBOARDING_STORAGE_KEYS.singleSessionNoteShown, shown)
  })
}
