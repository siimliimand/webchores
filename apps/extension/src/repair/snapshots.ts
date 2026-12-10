/**
 * The failure-time repair snapshot store (add-repair-flow task 1.3).
 *
 * When a run enters the `page-changed` wait, the host captures the failing
 * page's text from the still-open automation tab, MASKS it with the
 * recorder's masking, caps it at 60 KB UTF-8 and stores it here — so the
 * repair session (task 3.1) can still offer a repair if the live tab is gone
 * by the time the user opens the panel (design decision 5: "If that fails, a
 * repair is still offered from the stored snapshot taken at failure time").
 *
 * Masking: there is deliberately NO second masker. The recorder's masking
 * (task 2.7, `recorder/mask.ts`) turns captured values into stable
 * placeholders (`{{v1}}`, …) and persists the value→placeholder mapping in
 * the DEVICE-ONLY mapping store; `maskPageText` applies exactly that stored
 * mapping to the snapshot text — every recorded value is replaced by its
 * placeholder, nothing else is classified or rewritten. Values the recorder
 * never saw (page content the user never typed) stay in the snapshot BY
 * DESIGN: the snapshot is device-side data that only the repair prompt
 * consumes, quoted as data (design decision 5).
 *
 * Storage: one key (`repairSnapshots`, owned by `lib/stores.ts`) holding
 * `Record<runId, snapshot>`, through the injected storage driver —
 * MemoryDriver-compatible, the same discipline as every store in
 * `lib/stores.ts`.
 */

import { getStorageDriver } from '../lib/storage'
import { STORAGE_KEYS } from '../lib/stores'

/** One failing page's masked text snapshot, keyed by run id. */
export interface RepairSnapshot {
  workflowId: string
  /** The step that failed (the repair targets its document entry). */
  stepId: string
  /** The failure classification from `failure.pageChanged` (task 1.2). */
  kind: 'not-found' | 'ambiguous' | 'list-missing'
  /** The failing page's URL at capture time (the live-tab fallback re-navigates here). */
  url: string
  /** The masked page text, capped at {@link MAX_SNAPSHOT_BYTES} UTF-8 bytes. */
  snapshot: string
  /** When the capture was taken (ISO). */
  capturedAt: string
}

/** The stored shape: one snapshot per waiting run id. */
export type RepairSnapshotStore = Record<string, RepairSnapshot>

/** The snapshot cap: 60 KB UTF-8 bytes (design decision 5). */
export const MAX_SNAPSHOT_BYTES = 60 * 1024

/** The note appended when the capture had to be truncated to fit the cap. */
const TRUNCATION_NOTE = '\n[snapshot truncated at the 60 KB repair cap]'

/**
 * Replaces every recorded value with its recorder placeholder — the
 * recorder's masking applied to page text. The mapping is the device-only
 * store `saveMappingEntry` fills from `maskValue` (task 2.7): values are
 * matched longest-first so a value that contains another cannot leave the
 * shorter one's replacement half-masked.
 */
export function maskPageText(text: string, entries: Record<string, { value: string; type?: unknown } | undefined>): string {
  let masked = text
  const pairs = Object.entries(entries)
    .filter((pair): pair is [string, { value: string }] => typeof pair[1]?.value === 'string' && pair[1].value !== '')
    .sort((a, b) => (b[1]?.value.length ?? 0) - (a[1]?.value.length ?? 0))
  for (const [name, entry] of pairs) {
    masked = masked.split(entry.value).join(`{{${name}}}`)
  }
  return masked
}

/** UTF-8 byte length of `text`. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * Caps the snapshot at {@link MAX_SNAPSHOT_BYTES} UTF-8 bytes: on overflow a
 * shorter prefix (on a code-point boundary) is kept and the truncation note
 * appended — the note's bytes are part of the cap, so the total NEVER
 * exceeds it.
 */
export function capSnapshot(text: string): string {
  if (byteLength(text) <= MAX_SNAPSHOT_BYTES) return text
  const noteBytes = byteLength(TRUNCATION_NOTE)
  const budget = MAX_SNAPSHOT_BYTES - noteBytes
  const bytes = new TextEncoder().encode(text)
  // Walk back to a code-point boundary before slicing (never split one).
  let cut = budget
  while (cut > 0 && ((bytes[cut] ?? 0) & 0b1100_0000) === 0b1000_0000) cut--
  return new TextDecoder().decode(bytes.slice(0, cut)) + TRUNCATION_NOTE
}

/** The stored record under `STORAGE_KEYS.repairSnapshots`, read fresh. */
async function loadStore(): Promise<RepairSnapshotStore> {
  return (await getStorageDriver().get<RepairSnapshotStore>(STORAGE_KEYS.repairSnapshots)) ?? {}
}

/** Saves (or replaces) the run's snapshot. */
export async function saveRepairSnapshot(runId: string, entry: RepairSnapshot): Promise<void> {
  const store = await loadStore()
  store[runId] = entry
  await getStorageDriver().set(STORAGE_KEYS.repairSnapshots, store)
}

/** Loads one run's snapshot, or null when the run has none. */
export async function loadRepairSnapshot(runId: string): Promise<RepairSnapshot | null> {
  const store = await loadStore()
  return store[runId] ?? null
}

/** Removes one run's snapshot (expiry, user stop, resume). */
export async function removeRepairSnapshot(runId: string): Promise<void> {
  const store = await loadStore()
  if (!(runId in store)) return
  delete store[runId]
  await getStorageDriver().set(STORAGE_KEYS.repairSnapshots, store)
}
