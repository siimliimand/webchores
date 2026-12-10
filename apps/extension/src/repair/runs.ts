/**
 * The repair-run restart context + the "what the last repair fixed" record
 * (add-repair-flow tasks 3.2 and 3.4).
 *
 * - `repairRuns` (runId → context): the queue-entry facts a page-changed
 *   waiting run carries — the waiting `RunState` does NOT hold them in a
 *   form the restart can reuse one-to-one (the task's design decision 2:
 *   "restart, not resume" needs the SAME occurrence, the SAME inputs and
 *   the trigger). Written by the host when the run enters the wait
 *   (`finalizeWaiting`), consumed when an accepted repair restarts the
 *   occurrence, removed on expiry, user stop and resume — the context lives
 *   exactly as long as the wait (pinned by host/repairRestart.test.ts).
 * - `repairFixed` (workflowId → what the last ACCEPTED repair fixed): the
 *   chronic-failure detector (task 3.4, design decision 8) compares a new
 *   page-changed failure against this record — the repaired version failing
 *   page-changed at the SAME step is a failed repair.
 *
 * Storage: dedicated keys under `STORAGE_KEYS` (`repairRuns`,
 * `repairFixed`) through the injected storage driver — MemoryDriver-
 * compatible, the same discipline as every store in `lib/stores.ts`.
 * Device-only; nothing here rides the backend wire.
 */

import { getStorageDriver } from '../lib/storage'
import { STORAGE_KEYS } from '../lib/stores'

/** One waiting page-changed run's restart context (written at wait time). */
export interface RepairRunContext {
  runId: string
  workflowId: string
  /** The step that failed and started the repair. */
  stepId: string
  /** The failure classification (`failure.pageChanged`). */
  kind: 'not-found' | 'ambiguous' | 'list-missing'
  /** The occurrence this run belongs to; null for on-demand runs. */
  occurrence: { id: string; dueTimeIso: string } | null
  /** The entry's resolved inputs — carried over verbatim (restart, not resume). */
  resolvedInputs: Record<string, string>
  trigger: 'scheduled' | 'on-demand'
  /** The version the failing run executed. */
  versionAtFailure: number
}

/** workflowId → the run-id-keyed context map. */
export type RepairRunStore = Record<string, RepairRunContext>

/** What the last ACCEPTED repair fixed (the chronic detector's reference). */
export interface RepairFixedRecord {
  stepId: string
  /** The version the repair produced. */
  version: number
  /** When the repair was accepted (ISO). */
  at: string
}

/** Saves (or replaces) the run's restart context. */
export async function saveRepairRunContext(ctx: RepairRunContext): Promise<void> {
  const store = (await getStorageDriver().get<RepairRunStore>(STORAGE_KEYS.repairRuns)) ?? {}
  store[ctx.runId] = ctx
  await getStorageDriver().set(STORAGE_KEYS.repairRuns, store)
}

/** Loads one run's restart context, or undefined when the run has none. */
export async function loadRepairRunContext(runId: string): Promise<RepairRunContext | undefined> {
  return ((await getStorageDriver().get<RepairRunStore>(STORAGE_KEYS.repairRuns)) ?? {})[runId]
}

/** Removes one run's restart context (expiry, user stop, resume, restart). */
export async function removeRepairRunContext(runId: string): Promise<void> {
  const store = (await getStorageDriver().get<RepairRunStore>(STORAGE_KEYS.repairRuns)) ?? {}
  if (!(runId in store)) return
  delete store[runId]
  await getStorageDriver().set(STORAGE_KEYS.repairRuns, store)
}

/** Records what the last accepted repair fixed (overwrite = the newest repair is the reference). */
export async function saveRepairFixed(workflowId: string, record: RepairFixedRecord): Promise<void> {
  const store = (await getStorageDriver().get<Record<string, RepairFixedRecord>>(STORAGE_KEYS.repairFixed)) ?? {}
  store[workflowId] = record
  await getStorageDriver().set(STORAGE_KEYS.repairFixed, store)
}

/** The last accepted repair's record, or undefined when none was accepted yet. */
export async function loadRepairFixed(workflowId: string): Promise<RepairFixedRecord | undefined> {
  return ((await getStorageDriver().get<Record<string, RepairFixedRecord>>(STORAGE_KEYS.repairFixed)) ?? {})[workflowId]
}

/** The record dies with the workflow (deletion purges it alongside its stores). */
export async function removeRepairFixed(workflowId: string): Promise<void> {
  const store = (await getStorageDriver().get<Record<string, RepairFixedRecord>>(STORAGE_KEYS.repairFixed)) ?? {}
  if (!(workflowId in store)) return
  delete store[workflowId]
  await getStorageDriver().set(STORAGE_KEYS.repairFixed, store)
}
