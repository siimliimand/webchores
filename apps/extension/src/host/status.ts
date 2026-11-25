/**
 * The `get-status` snapshot builder (task 4.1 protocol, rendered by the side
 * panel). Pure derivation over the stores + `deriveBadge` — the background
 * handler and tests call it directly; no browser involved.
 */

import type { RunRecord } from '../lib/stores'
import {
  loadActiveRun,
  loadKillSwitch,
  loadRunHistory,
  loadRunQueue,
  loadWaitingRuns,
  loadWorkflows,
  type ChangeLogEntry,
  type WorkflowRecord,
  type WorkflowStore,
} from '../lib/stores'
import { deriveBadge } from '../lib/badge'
import type { StatusSnapshot, WorkflowStatusEntry } from '../lib/protocol'

/**
 * The schedule flags are derived from the append-only change log until the
 * scheduling host (task group 5) owns a dedicated schedule store: the last
 * `scheduled`/`unscheduled` entry for a version decides.
 */
function isScheduled(changeLog: ChangeLogEntry[], version: number): boolean {
  for (let index = changeLog.length - 1; index >= 0; index--) {
    const entry = changeLog[index]
    if (entry?.version === version && (entry.kind === 'scheduled' || entry.kind === 'unscheduled')) {
      return entry.kind === 'scheduled'
    }
  }
  return false
}

function workflowEntry(record: WorkflowRecord): WorkflowStatusEntry {
  const versions = Object.keys(record.versions)
    .map(Number)
    .sort((a, b) => a - b)
    .map((version) => {
      const entry = record.versions[version]
      const approval = record.approvals[version]
      return {
        version,
        importedAt: entry?.importedAt ?? '',
        approved: approval !== undefined,
        approvedAt: approval?.approvedAt,
        requestedOrigins: approval?.requestedOrigins ?? [],
        requestedOptionalPermissions: approval?.requestedOptionalPermissions ?? [],
        scheduled: isScheduled(record.changeLog, version),
        active: record.activeVersion === version,
      }
    })
  return {
    id: record.id,
    name: record.name,
    activeVersion: record.activeVersion ?? null,
    versions,
  }
}

/** Workflow id → most recent recorded run (history is ordered oldest-first). */
export function lastRunPerWorkflow(history: RunRecord[]): Record<string, RunRecord> {
  const last: Record<string, RunRecord> = {}
  for (const record of history) last[record.workflowId] = record
  return last
}

export async function buildStatusSnapshot(): Promise<StatusSnapshot> {
  const [workflows, activeRun, waitingRuns, queuedRuns, killSwitch, history] = await Promise.all([
    loadWorkflows() as Promise<WorkflowStore>,
    loadActiveRun(),
    loadWaitingRuns(),
    loadRunQueue(),
    loadKillSwitch(),
    loadRunHistory(),
  ])
  const held = killSwitch !== null
  return {
    workflows: Object.values(workflows).map(workflowEntry),
    activeRun,
    waitingRuns,
    queuedRuns,
    held,
    lastRunPerWorkflow: lastRunPerWorkflow(history),
    badge: deriveBadge({ held, activeRun, waitingRuns }).state,
  }
}
