/**
 * The kill switch (task 4.11): one user action that stops everything.
 *
 * `engage` — engage the store flag, stop the ACTIVE run as
 * `stopped-by-user` (through the normal terminal path, so history + outbox
 * are recorded), recompute the badge. Queued and waiting runs are HELD, not
 * dropped: they stay exactly where they are until release.
 *
 * `release` — clear the flag and re-open the queue (`wait-resolved`);
 * waiting runs resume when their own signal arrives (sign-in observed,
 * question answered), never because of the release itself.
 *
 * While held, `maybeStartNext` and `resumeWaiting` refuse — the hold lives
 * in the store, so it survives worker restarts.
 */

import { isTerminal, type MachineEvent, type RunState } from '@bwa/interpreter'
import { clearKillSwitch, engageKillSwitch } from '../lib/stores'
import type { MaybeStartReason } from './types'

/** The slice of the host the flows need (runner.ts provides it). */
export interface KillSwitchHost {
  loadActiveRun(): Promise<RunState | null>
  advanceActive(event: MachineEvent): Promise<void>
  recomputeBadge(): Promise<void>
  maybeStartNext(reason: MaybeStartReason): Promise<void>
  /** Idempotent release of the run keep-awake (task 5.3; engage = nothing runs). */
  releaseKeepAwake(): void
}

export async function engageKillSwitchFlow(host: KillSwitchHost): Promise<void> {
  const active = await host.loadActiveRun()
  await engageKillSwitch()
  // Stop-request only makes sense for a live run; a stale persisted terminal
  // state (crash mid-finalize) is left to recovery to clean up.
  if (active !== null && !isTerminal(active.status)) {
    await host.advanceActive({ type: 'stop-request' })
  }
  // The stop path above releases through finalizeTerminal; the explicit
  // release covers every other path (kill switch engages → nothing runs →
  // the machine may sleep).
  host.releaseKeepAwake()
  await host.recomputeBadge()
}

export async function releaseKillSwitchFlow(host: KillSwitchHost): Promise<void> {
  await clearKillSwitch()
  await host.recomputeBadge()
  await host.maybeStartNext('wait-resolved')
}
