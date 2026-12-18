/**
 * The `get-status` snapshot builder (task 4.1 protocol, rendered by the side
 * panel). Pure derivation over the stores + `deriveBadge` — the background
 * handler and tests call it directly; no browser involved.
 */

import { longestPauseSeconds } from '@bwa/workflow-schema'
import type { RunRecord } from '../lib/stores'
import type { StepLogEntry } from '@bwa/interpreter'
import {
  isPairedSettings,
  loadActiveRun,
  loadAwaySummary,
  loadDeviceNotices,
  loadKillSwitch,
  loadNoticePrefs,
  loadRunHistory,
  loadRunQueue,
  loadSettings,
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
import { loadWatchStore } from './watchStore'

/**
 * The schedule flags read the dedicated schedule store (task 5.1) — the same
 * source of truth the alarms are rebuilt from, so the panel shows exactly
 * what will fire. The change-log `scheduled`/`unscheduled` entries still
 * flow (audit trail); they no longer decide the flag.
 */
function isScheduled(schedules: ScheduleStore, record: WorkflowRecord, version: number): boolean {
  // Approval stores an entry for every workflow; without a trigger it never fires.
  return schedules[record.id]?.version === version && record.versions[version]?.doc.trigger !== undefined
}

/**
 * add-email-file-attachments (task 3.3): the saved file's name extracted
 * from a run log's attachment-skip note (the PINNED interpreter note
 * contract — the backend parses the same strings from step_logs.warnings).
 * Undefined when no run ever named a file — the panel then says "the file".
 */
export function attachmentSavedName(log: StepLogEntry[]): string | undefined {
  for (const entry of log) {
    for (const warning of entry.warnings ?? []) {
      const match = /^attachment skipped: (?:watch method|too large \([0-9.]+ MB\)) — saved as (.+)$/.exec(warning)
      const name = match?.[1]
      if (name !== undefined && name !== '') return name
    }
  }
  return undefined
}

/**
 * add-email-file-attachments (task 3.3): the snapshot field for an UNPAIRED
 * device whose workflow attaches a file — the attachment needs the paired
 * backend, so the panel explains why the file will not be emailed and where
 * it is. Undefined when paired or when no version attaches a file.
 */
function unpairedAttachmentField(record: WorkflowRecord, unpaired: boolean, lastRun: RunRecord | undefined): { filename?: string } | undefined {
  if (!unpaired) return undefined
  const doc = record.activeVersion !== undefined ? record.versions[record.activeVersion]?.doc : undefined
  const attaches = doc?.steps.some((step) => step.type === 'output' && step.kind === 'email_notice' && step.attach !== undefined) ?? false
  if (!attaches) return undefined
  const filename = lastRun === undefined ? undefined : attachmentSavedName(lastRun.state.log)
  return { ...(filename !== undefined ? { filename } : {}) }
}

/**
 * add-watch-workflows (task 3.4): the workflow's device-side Watch state for
 * the side panel row — baseline moment, last committed check, latest new
 * item texts. Read from the watch store (chrome.storage.local) ONLY, never
 * from the server; undefined when the device holds no entry for the
 * workflow (it never committed a check).
 */
function watchField(record: WorkflowRecord, watchStore: import('./watchStore').WatchStoreMap): WorkflowStatusEntry['watch'] | undefined {
  const entry = watchStore[record.id]
  if (entry === undefined || entry.fingerprint === null) return undefined // never committed a check
  return {
    ...(entry.baselineAt !== undefined ? { baselineAt: entry.baselineAt } : {}),
    ...(entry.lastCheckAt !== undefined ? { lastCheckAt: entry.lastCheckAt } : {}),
    ...(entry.latestNewItems !== undefined ? { latestNewItems: entry.latestNewItems.map((item) => item.text) } : {}),
    ...(entry.latestNewAt !== undefined ? { latestNewAt: entry.latestNewAt } : {}),
  }
}

function workflowEntry(record: WorkflowRecord, schedules: ScheduleStore, noticePrefs: Record<string, { successNotices?: boolean }>, unpairedAttachment?: { filename?: string }, watch?: WorkflowStatusEntry['watch']): WorkflowStatusEntry {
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
        // add-readiness-check (design decision 5): the version's stored
        // readiness evidence, when it has any (a new version has none).
        ...(entry?.evidence !== undefined ? { evidence: entry.evidence } : {}),
      }
    })
  const trigger = record.activeVersion !== undefined ? record.versions[record.activeVersion]?.doc.trigger : undefined
  const activeDoc = record.activeVersion !== undefined ? record.versions[record.activeVersion]?.doc : undefined
  const pauseSeconds = activeDoc === undefined ? 0 : longestPauseSeconds(activeDoc)
  return {
    id: record.id,
    name: record.name,
    activeVersion: record.activeVersion ?? null,
    versions,
    ...(trigger !== undefined ? { trigger } : {}),
    ...(pauseSeconds > 0 ? { longestPauseSeconds: pauseSeconds } : {}),
    // Task 3.3: the schedule's paused state (design decision 7) — the
    // panel renders the paused card with a Resume action.
    ...(schedules[record.id]?.paused === true ? { schedulePaused: true } : {}),
    // Task 6.1: the per-workflow success-notice toggle's current state.
    ...(noticePrefs[record.id]?.successNotices === true ? { successNotices: true } : {}),
    // add-email-file-attachments (task 3.3): present only on an unpaired
    // device whose workflow attaches a file (additive-field convention).
    ...(unpairedAttachment !== undefined ? { unpairedAttachment } : {}),
    // add-watch-workflows (task 3.4): the device-side Watch row state.
    ...(watch !== undefined ? { watch } : {}),
  }
}

/** Workflow id → most recent recorded run (history is ordered oldest-first). */
export function lastRunPerWorkflow(history: RunRecord[]): Record<string, RunRecord> {
  const last: Record<string, RunRecord> = {}
  for (const record of history) last[record.workflowId] = record
  return last
}

export async function buildStatusSnapshot(): Promise<StatusSnapshot> {
  const [workflows, activeRun, waitingRuns, queuedRuns, killSwitch, history, schedules, signInRequests, awaySummary, recorderSession, deviceNotices, noticePrefs, settings, watchStore] =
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
      // add-email-file-attachments (task 3.3): the pairing state decides the
      // per-workflow unpaired-attachment hint.
      loadSettings(),
      // add-watch-workflows (task 3.4): the device-side Watch rows.
      loadWatchStore(),
    ])
  const held = killSwitch !== null
  const lastRuns = lastRunPerWorkflow(history)
  const unpaired = !isPairedSettings(settings)
  return {
    workflows: Object.values(workflows).map((record) =>
      workflowEntry(
        record,
        schedules,
        noticePrefs,
        unpairedAttachmentField(record, unpaired, lastRuns[record.id]),
        watchField(record, watchStore),
      ),
    ),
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
