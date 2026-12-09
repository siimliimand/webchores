/**
 * The `get-status` snapshot builder (task 4.1 protocol, rendered by the side
 * panel). Pure derivation over the stores + `deriveBadge` — the background
 * handler and tests call it directly; no browser involved.
 */

import type { RunRecord } from '../lib/stores'
import {
  loadActiveRun,
  loadAwaySummary,
  loadKillSwitch,
  loadRunHistory,
  loadRunQueue,
  loadSchedules,
  loadSignInRequests,
  loadWaitingRuns,
  loadWorkflows,
  type WorkflowRecord,
  type WorkflowStore,
} from '../lib/stores'
import { deriveBadge } from '../lib/badge'
import type { StatusSnapshot, WorkflowStatusEntry } from '../lib/protocol'
import { loadRecorderSession } from '../recorder/store'

/**
 * The schedule flags read the dedicated schedule store (task 5.1) — the same
 * source of truth the alarms are rebuilt from, so the panel shows exactly
 * what will fire. The change-log `scheduled`/`unscheduled` entries still
 * flow (audit trail); they no longer decide the flag.
 */
function isScheduled(schedules: Record<string, { version: number }>, record: WorkflowRecord, version: number): boolean {
  return schedules[record.id]?.version === version
}

function workflowEntry(record: WorkflowRecord, schedules: Record<string, { version: number }>): WorkflowStatusEntry {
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
        scheduled: isScheduled(schedules, record, version),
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
  const [workflows, activeRun, waitingRuns, queuedRuns, killSwitch, history, schedules, signInRequests, awaySummary, recorderSession] =
    await Promise.all([
      loadWorkflows() as Promise<WorkflowStore>,
      loadActiveRun(),
      loadWaitingRuns(),
      loadRunQueue(),
      loadKillSwitch(),
      loadRunHistory(),
      loadSchedules(),
      loadSignInRequests(),
      loadAwaySummary(),
      // The live recording session (tasks 2.1/2.10 of add-recorder): null
      // when idle — additive, everything above is untouched.
      loadRecorderSession(),
    ])
  const held = killSwitch !== null
  return {
    workflows: Object.values(workflows).map((record) => workflowEntry(record, schedules)),
    activeRun,
    waitingRuns,
    queuedRuns,
    signInRequests: signInRequests.map((request) => ({
      site: request.site,
      openedAt: request.openedAt,
      waitingRunCount: request.joinedRunIds.length,
      source: request.source,
    })),
    held,
    lastRunPerWorkflow: lastRunPerWorkflow(history),
    awaySummary,
    recorderSession:
      recorderSession === null
        ? null
        : {
            workflowId: recorderSession.workflowId,
            name: recorderSession.name,
            origin: recorderSession.origin,
            startedAt: recorderSession.startedAt,
            status: recorderSession.status,
            stepCount: recorderSession.steps.length,
          },
    badge: deriveBadge({
      held,
      activeRun,
      waitingRuns,
      openSignInRequests: signInRequests.length,
      awayUnseen: awaySummary !== null && !awaySummary.seen,
    }).state,
  }
}
