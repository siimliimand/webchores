/**
 * The panel's pages (decision 035): which pages exist, what each workflow
 * card says in plain words, and what makes a tab carry a mark. Pure — the
 * components only render what this file decides.
 */

import type { DeliveryStatus, StatusSnapshot } from '../../lib/protocol'
import { toPendingQuestions, toWorkflowRows, type LastRunView, type PendingQuestionView, type WorkflowRow } from './view-model'

/** A place the user can be in. `workflow` sits under Home, the last three under Settings. */
export type Page =
  | { kind: 'home' }
  | { kind: 'workflow'; workflowId: string }
  | { kind: 'activity' }
  | { kind: 'settings' }
  | { kind: 'account' }
  | { kind: 'files' }
  | { kind: 'recordings' }

export type Tab = 'home' | 'activity' | 'settings'

/** The tab that is lit while a page is open. */
export function tabOf(page: Page): Tab {
  switch (page.kind) {
    case 'home':
    case 'workflow':
      return 'home'
    case 'activity':
      return 'activity'
    case 'settings':
    case 'account':
    case 'files':
    case 'recordings':
      return 'settings'
  }
}

export interface WorkflowState {
  /** Colour of the card's dot. `attention` = the user must do something. */
  tone: 'ok' | 'busy' | 'attention' | 'idle'
  text: string
}

/** The one thing worth knowing about a workflow right now, most urgent first. */
export function workflowState(row: WorkflowRow): WorkflowState {
  if (row.runNow?.kind === 'waiting') return { tone: 'attention', text: 'Waiting for you' }
  if (row.runNow?.kind === 'running') return { tone: 'busy', text: 'Running now' }
  if (row.runNow?.kind === 'queued') return { tone: 'busy', text: 'Waiting to start' }
  if (activeVersionOf(row) === null) return { tone: 'attention', text: 'Review it before the first run' }
  if (row.schedulePaused) return { tone: 'attention', text: 'Schedule paused after a failed run' }
  if (row.lastRun?.status === 'failed-and-notified') return { tone: 'attention', text: 'The last run failed' }
  if (row.lastRun?.status === 'expired-missed') return { tone: 'attention', text: 'The last run was missed' }
  if (row.schedule !== undefined) return { tone: 'ok', text: 'On schedule' }
  return { tone: 'idle', text: 'Runs when you start it' }
}

/** The version that runs; null until one is approved. */
export function activeVersionOf(row: WorkflowRow): number | null {
  return row.versions.find((version) => version.active)?.version ?? null
}

/**
 * The version waiting for the user's review: only one NEWER than the one in
 * use. An older version that was never approved is history, not a task.
 */
export function versionToReview(row: WorkflowRow): number | null {
  const newest = row.newestUnapprovedVersion
  if (newest === null) return null
  const active = activeVersionOf(row)
  return active === null || newest > active ? newest : null
}

/** Questions without the sign-in waits: those have their own card on Home. */
export function homeQuestions(questions: PendingQuestionView[]): PendingQuestionView[] {
  return questions.filter((question) => question.kind !== 'sign-in')
}

/** How many things wait for the user — the number on the Workflows tab. */
export function needsYouCount(snapshot: StatusSnapshot | null): number {
  if (snapshot === null) return 0
  return snapshot.signInRequests.length + homeQuestions(toPendingQuestions(snapshot)).length
}

/** Something only the Account page explains: it marks the way there. */
export function accountNeedsLook(status: DeliveryStatus | null): boolean {
  if (status === null) return false
  if (status.accountDeleted) return !status.accountDeletedNoticeSeen
  return status.paired && (status.lastSyncError !== null || status.schedulesSyncError !== null || status.backupSyncError !== null)
}

export interface RecentResult {
  workflowId: string
  workflowName: string
  lastRun: LastRunView
}

/** Each workflow's last run, newest first. */
export function toRecentResults(snapshot: StatusSnapshot, now: Date): RecentResult[] {
  const recordedAt = (workflowId: string): number => Date.parse(snapshot.lastRunPerWorkflow[workflowId]?.recordedAt ?? '') || 0
  return toWorkflowRows(snapshot, now)
    .flatMap((row) => (row.lastRun === null ? [] : [{ workflowId: row.workflowId, workflowName: row.name, lastRun: row.lastRun }]))
    .sort((a, b) => recordedAt(b.workflowId) - recordedAt(a.workflowId))
}
