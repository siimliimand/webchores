/**
 * The `get-status` snapshot builder (task 4.1 protocol, rendered by the side
 * panel). Pure derivation over the stores + `deriveBadge` — the background
 * handler and tests call it directly; no browser involved.
 */

import type { RunRecord } from '../lib/stores'
import {
  loadActiveRun,
  loadAwaySummary,
  loadDeviceNotices,
  loadKillSwitch,
  loadNoticePrefs,
  loadRunHistory,
  loadRunQueue,
  loadSchedules,
  loadSignInRequests,
  loadWaitingRuns,
  loadWorkflows,
  type ScheduleStore,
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
function isScheduled(schedules: ScheduleStore, record: WorkflowRecord, version: number): boolean {
  return schedules[record.id]?.version === version
}

function workflowEntry(record: WorkflowRecord, schedules: ScheduleStore, noticePrefs: Record<string, { successNotices?: boolean }>): WorkflowStatusEntry {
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
    // Task 3.3: the schedule's paused state (design decision 7) — the
    // panel renders the paused card with a Resume action.
    ...(schedules[record.id]?.paused === true ? { schedulePaused: true } : {}),
    // Task 6.1: the per-workflow success-notice toggle's current state.
    ...(noticePrefs[record.id]?.successNotices === true ? { successNotices: true } : {}),
  }
}

/** Workflow id → most recent recorded run (history is ordered oldest-first). */
export function lastRunPerWorkflow(history: RunRecord[]): Record<string, RunRecord> {
  const last: Record<string, RunRecord> = {}
  for (const record of history) last[record.workflowId] = record
  return last
}

export async function buildStatusSnapshot(): Promise<StatusSnapshot> {
  const [workflows, activeRun, waitingRuns, queuedRuns, killSwitch, history, schedules, signInRequests, awaySummary, recorderSession, deviceNotices, noticePrefs] =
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
      // Device notices + per-workflow notice prefs (tasks 3.3/5.2/6.1 of
      // harden-run-correctness) — additive reads, everything above untouched.
      loadDeviceNotices(),
      loadNoticePrefs(),
    ])
  const held = killSwitch !== null
  return {
    workflows: Object.values(workflows).map((record) => workflowEntry(record, schedules, noticePrefs)),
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
    deviceNotices,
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
