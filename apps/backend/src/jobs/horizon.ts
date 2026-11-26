/**
 * Seam loader for the sync wave's horizon extension (task 9.5): the sync wave
 * exports `extendExpectedRunHorizon(opts)` from `src/sync/`, expanding live
 * schedule registrations into expected_runs rows up to ~now+7d. The
 * reconciliation sweep calls it hourly so expected rows always exist before
 * their due time.
 *
 * The sync wave lands in parallel with this file, so the import is LAZY and
 * name-checked: until the module exists (or if the export moved), the sweep
 * logs an honest warning and continues with reconciliation — it never crashes
 * the queue. When integration lands, add the module specifier to the
 * candidates list below (documented in the README Jobs section).
 */

export interface HorizonExtenderDeps {
  log: (line: string) => void
}

/** Loose contract: we only know the pinned name and that it expands rows. */
export type HorizonExtender = (opts: unknown) => Promise<unknown>

/** Candidate module specifiers, most-likely first (see README Jobs). */
export const HORIZON_MODULE_CANDIDATES = ['../sync/horizon.js', '../sync/index.js', '../sync/schedules.js'] as const

let cached: HorizonExtender | null | undefined

export async function loadHorizonExtender(deps: HorizonExtenderDeps): Promise<HorizonExtender | null> {
  if (cached !== undefined) return cached
  // Widen to plain strings so TypeScript does not try to statically resolve
  // the (not-yet-existing) sync modules.
  const candidates: readonly string[] = HORIZON_MODULE_CANDIDATES
  for (const specifier of candidates) {
    try {
      const mod: Record<string, unknown> = await import(/* @vite-ignore */ specifier)
      const candidate = mod['extendExpectedRunHorizon']
      if (typeof candidate === 'function') {
        deps.log(`[jobs:horizon] using extendExpectedRunHorizon from ${specifier}`)
        cached = candidate as HorizonExtender
        return cached
      }
    } catch {
      // Module not present yet — try the next candidate, then warn below.
    }
  }
  deps.log(
    '[jobs:horizon] extendExpectedRunHorizon seam not present yet — skipping horizon extension (see README Jobs section)',
  )
  cached = null
  return cached
}

/** Tests: clear the memoized loader so a newly-landed module (or an injected stub) is picked up. */
export function resetHorizonExtenderCacheForTests(): void {
  cached = undefined
}
