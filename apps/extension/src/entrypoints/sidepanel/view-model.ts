/**
 * Pure view models for the side panel (task 4.12): `StatusSnapshot` → the
 * rows and sections the components render, plus the dev-flag gating decision
 * for the file-import control (task 4.4).
 *
 * No react, no `chrome.*`, no messaging — every mapping is a function of its
 * inputs (relative times take `now` as an argument) so vitest can pin
 * formatting and ordering in plain Node. Component correctness lands in e2e
 * later; these modules must stay import-safe without a browser runtime.
 */

import type { RunState } from '@bwa/interpreter'
import { deriveBadge, type BadgeKind } from '../../lib/badge'
import type { StatusSnapshot, WorkflowStatusEntry } from '../../lib/protocol'
import type { DevFlags, QueueEntry, RunRecord } from '../../lib/stores'

/* ------------------------------------------------------------------ */
/* Workflow list rows (task 4.12)                                      */
/* ------------------------------------------------------------------ */

export type VersionBadgeKind = 'approved' | 'scheduled' | 'active'

/** One version of one workflow, as the list renders it (newest first). */
export interface VersionRow {
  version: number
  approved: boolean
  scheduled: boolean
  active: boolean
  /** Chips to render, in display order: active, scheduled, approved. */
  badges: VersionBadgeKind[]
}

/** "Last run" line for one workflow, e.g. "Succeeded · 5 min ago". */
export interface LastRunView {
  status: RunState['status']
  statusLabel: string
  whenLabel: string
}

export interface WorkflowRow {
  workflowId: string
  name: string
  versions: VersionRow[]
  /** Highest version without an approval record; null when all approved. */
  newestUnapprovedVersion: number | null
  lastRun: LastRunView | null
}

const STATUS_LABELS: Record<RunState['status'], string> = {
  queued: 'Queued',
  running: 'Running',
  'sign-in-requested': 'Waiting for sign-in',
  'ask-human': 'Waiting for your answer',
  succeeded: 'Succeeded',
  'failed-and-notified': 'Failed',
  'expired-missed': 'Missed',
  'skipped-duplicate': 'Skipped (duplicate)',
  'stopped-by-user': 'Stopped by you',
}

/** One shared clock makes every label in a panel refresh consistent. */
export function formatRelativeTime(iso: string, now: Date): string {
  const then = Date.parse(iso)
  if (Number.isNaN(then)) return 'unknown time'
  const deltaMs = now.getTime() - then
  if (deltaMs < 45_000) return 'just now'
  const minutes = Math.round(deltaMs / 60_000)
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(deltaMs / 3_600_000)
  if (hours < 24) return `${hours} h ago`
  return `${Math.round(deltaMs / 86_400_000)} d ago`
}

export function statusLabel(status: RunState['status']): string {
  return STATUS_LABELS[status]
}

function toVersionRow(entry: WorkflowStatusEntry['versions'][number]): VersionRow {
  const badges: VersionBadgeKind[] = []
  if (entry.active) badges.push('active')
  if (entry.scheduled) badges.push('scheduled')
  if (entry.approved) badges.push('approved')
  return {
    version: entry.version,
    approved: entry.approved,
    scheduled: entry.scheduled,
    active: entry.active,
    badges,
  }
}

function toLastRunView(record: RunRecord, now: Date): LastRunView {
  return {
    status: record.state.status,
    statusLabel: statusLabel(record.state.status),
    whenLabel: formatRelativeTime(record.recordedAt, now),
  }
}

function toWorkflowRow(entry: WorkflowStatusEntry, lastRun: RunRecord | undefined, now: Date): WorkflowRow {
  // Newest first so the version list reads top-down and the newest
  // unapproved version (the one "Approve" opens) is the first hit.
  const versions = [...entry.versions].sort((a, b) => b.version - a.version).map(toVersionRow)
  const newestUnapproved = versions.find((version) => !version.approved)
  return {
    workflowId: entry.id,
    name: entry.name,
    versions,
    newestUnapprovedVersion: newestUnapproved === undefined ? null : newestUnapproved.version,
    lastRun: lastRun === undefined ? null : toLastRunView(lastRun, now),
  }
}

/** Rows for the workflow list, sorted by name (then id) for stable display. */
export function toWorkflowRows(snapshot: StatusSnapshot, now: Date): WorkflowRow[] {
  return snapshot.workflows
    .map((entry) => toWorkflowRow(entry, snapshot.lastRunPerWorkflow[entry.id], now))
    .sort((a, b) => a.name.localeCompare(b.name) || a.workflowId.localeCompare(b.workflowId))
}

/* ------------------------------------------------------------------ */
/* Status sections (task 4.12)                                         */
/* ------------------------------------------------------------------ */

export interface ActiveRunView {
  runId: string
  workflowName: string
  status: RunState['status']
  /** 1-based step the run is on (`RunState.stepIndex` is the NEXT step). */
  stepNumber: number
  /**
   * Total steps when known; always null in v1 — the status snapshot does not
   * carry the workflow document, so the panel renders "Step N" without a total.
   */
  stepTotal: number | null
}

export interface PendingQuestionView {
  runId: string
  workflowName: string
  /** `ask-human` renders as a question; `sign-in-requested` as "needs sign-in". */
  kind: 'question' | 'sign-in'
  message: string
}

export interface QueuedRunView {
  runId: string
  workflowName: string
  trigger: QueueEntry['trigger']
  enqueuedLabel: string
}

function resolveName(snapshot: StatusSnapshot, workflowId: string): string {
  const entry = snapshot.workflows.find((candidate) => candidate.id === workflowId)
  return entry?.name ?? workflowId
}

export function toActiveRunView(snapshot: StatusSnapshot): ActiveRunView | null {
  const run = snapshot.activeRun
  if (run === null) return null
  return {
    runId: run.runId,
    workflowName: resolveName(snapshot, run.workflowId),
    status: run.status,
    stepNumber: run.stepIndex + 1,
    stepTotal: null,
  }
}

/** Ask-human waits and sign-in waits, in the snapshot's waiting order. */
export function toPendingQuestions(snapshot: StatusSnapshot): PendingQuestionView[] {
  return snapshot.waitingRuns.map((run) => {
    const workflowName = resolveName(snapshot, run.workflowId)
    if (run.status === 'sign-in-requested') {
      return {
        runId: run.runId,
        workflowName,
        kind: 'sign-in',
        message: run.waiting?.message ?? `Sign in to ${workflowName} so the run can continue.`,
      }
    }
    return {
      runId: run.runId,
      workflowName,
      kind: 'question',
      message: run.waiting?.message ?? 'The workflow has a question for you.',
    }
  })
}

/** Queued runs in arrival order (array order = FIFO, stores.ts contract). */
export function toQueuedRuns(snapshot: StatusSnapshot, now: Date): QueuedRunView[] {
  return snapshot.queuedRuns.map((entry) => ({
    runId: entry.runId,
    workflowName: resolveName(snapshot, entry.workflowId),
    trigger: entry.trigger,
    enqueuedLabel: formatRelativeTime(entry.enqueuedAt, now),
  }))
}

/* ------------------------------------------------------------------ */
/* Badge strip (task 4.12)                                             */
/* ------------------------------------------------------------------ */

const BADGE_KIND_LABELS: Record<BadgeKind, string> = {
  idle: 'Idle',
  running: 'Running',
  'needs-signin': 'Needs sign-in',
  'needs-attention': 'Needs attention',
}

export interface BadgeChip {
  kind: BadgeKind
  label: string
  text: string | null
  color: string | null
  title: string
}

/**
 * The strip mirrors the toolbar badge: the kind is re-derived with the same
 * pure function the background uses (`deriveBadge`, lib/badge.ts); the text,
 * colour and title come from `snapshot.badge` when the background reported
 * them, falling back to the derivation for idle (nulls).
 */
export function toBadgeChip(snapshot: StatusSnapshot): BadgeChip {
  const derived = deriveBadge({
    held: snapshot.held,
    activeRun: snapshot.activeRun,
    waitingRuns: snapshot.waitingRuns,
    openSignInRequests: snapshot.signInRequests.length,
  })
  const label = BADGE_KIND_LABELS[derived.kind]
  const state = derived.state
  return {
    kind: derived.kind,
    label,
    text: snapshot.badge.text ?? state.text,
    color: snapshot.badge.color ?? state.color,
    title: snapshot.badge.title ?? state.title ?? label,
  }
}

/* ------------------------------------------------------------------ */
/* File-import gating (task 4.4)                                       */
/* ------------------------------------------------------------------ */

/**
 * The import control is enabled only when the background-owned developer
 * flag is set. The panel reads the same `devFlags` storage key the service
 * worker writes (`loadDevFlags` through the driver seam, which defaults to
 * chrome.storage.local); an unreachable store (non-extension runtime) reads
 * as "flags off", so the control stays disabled.
 */
export function isImportEnabled(flags: DevFlags | null | undefined): boolean {
  return flags?.importWorkflowFile === true
}
