/**
 * Workflow list (task 4.12): one row per workflow — name, version chips with
 * approved / scheduled / active badges, last-run outcome + when, and the
 * actions: "Run now" (`run-on-demand`) and "Approve" (opens the approval
 * screen for the newest unapproved version).
 *
 * ADD-RECORDER (task 4.5): when `onDeleteWorkflow` is provided (the panel
 * passes it only under the `recorderInspect` dev flag — pilot tooling), a
 * per-row Delete action appears with an inline confirm; it deletes the
 * workflow AND the recording that belongs to it (`deleteWorkflowRecord`).
 *
 * add-version-history-and-diff (task 2.3): when `onHistory` is provided, a
 * per-row History action opens the version history view (versions, notes,
 * approvals, compare, restore) — restore-older-version now lives THERE, so
 * this list itself still offers no restore control.
 */

import { useState } from 'react'
import type { WorkflowRow } from '../view-model'

export interface WorkflowListProps {
  rows: WorkflowRow[]
  onRunNow: (workflowId: string) => void
  onApprove: (workflowId: string, version: number) => void
  /** Resume a paused schedule (task 3.3); absent = hidden. */
  onResumeSchedule?: (workflowId: string) => void
  /** Toggle the per-workflow success notices (task 6.1); absent = hidden. */
  onToggleSuccessNotices?: (workflowId: string, enabled: boolean) => void
  /** Open the version history view (add-version-history-and-diff task 2.3); absent = hidden. */
  onHistory?: (workflowId: string) => void
  /** Dev-flag-gated (recorderInspect) delete-with-recording action; absent = hidden. */
  onDeleteWorkflow?: (workflowId: string) => void
}

const BADGE_CLASS: Record<WorkflowRow['versions'][number]['badges'][number], string> = {
  active: 'chip chip--active',
  scheduled: 'chip chip--scheduled',
  approved: 'chip chip--approved',
}

const BADGE_LABEL: Record<WorkflowRow['versions'][number]['badges'][number], string> = {
  active: 'active',
  scheduled: 'scheduled',
  approved: 'approved',
}

export function WorkflowList({ rows, onRunNow, onApprove, onResumeSchedule, onToggleSuccessNotices, onHistory, onDeleteWorkflow }: WorkflowListProps) {
  // Two-click inline confirm for the delete-with-recording action.
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  if (rows.length === 0) {
    return (
      <p className="empty">No workflows imported yet.</p>
    )
  }
  return (
    <ul className="workflow-list" id="workflow-list">
      {rows.map((row) => {
        const newest = row.newestUnapprovedVersion
        const hasActive = row.versions.some((version) => version.active)
        const confirmingDelete = onDeleteWorkflow !== undefined && confirmingDeleteId === row.workflowId
        return (
          <li key={row.workflowId} className="workflow-row card">
            <div className="workflow-head">
              <strong>{row.name}</strong>
              <span className="row-actions">
                {newest !== null && (
                  <button
                    type="button"
                    className="btn btn--primary btn--small"
                    onClick={() => onApprove(row.workflowId, newest)}
                  >
                    Approve v{newest}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() => onRunNow(row.workflowId)}
                  disabled={!hasActive}
                  title={hasActive ? 'Run this workflow now (choose the inputs first)' : 'Approve a version first'}
                >
                  Run now
                </button>
                {onHistory !== undefined && (
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => onHistory(row.workflowId)}
                    title="Every stored version — notes, approvals, compare and restore"
                  >
                    History
                  </button>
                )}
                {onToggleSuccessNotices !== undefined && (
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => onToggleSuccessNotices(row.workflowId, !row.successNotices)}
                    title="When off (the default), success emails stop after the first two fetches of this version. Failures always email."
                  >
                    {row.successNotices ? 'Success emails: on' : 'Success emails: first 2'}
                  </button>
                )}
                {onDeleteWorkflow !== undefined &&
                  (confirmingDelete ? (
                    <>
                      <button
                        type="button"
                        className="btn btn--small btn--release"
                        onClick={() => {
                          setConfirmingDeleteId(null)
                          onDeleteWorkflow(row.workflowId)
                        }}
                      >
                        Confirm delete
                      </button>
                      <button type="button" className="btn btn--small" onClick={() => setConfirmingDeleteId(null)}>
                        Keep
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--small btn--hold"
                      onClick={() => setConfirmingDeleteId(row.workflowId)}
                      title="Delete this workflow and its recording (pilot tooling)"
                    >
                      Delete
                    </button>
                  ))}
              </span>
            </div>

            <ul className="versions">
              {row.versions.map((version) => (
                <li key={version.version} className="version-item">
                  <span className="version-number">v{version.version}</span>
                  {version.badges.map((badge) => (
                    <span key={badge} className={BADGE_CLASS[badge]}>
                      {BADGE_LABEL[badge]}
                    </span>
                  ))}
                </li>
              ))}
            </ul>

            <p className="last-run muted">
              {row.lastRun === null
                ? 'Never run.'
                : `Last run: ${row.lastRun.statusLabel} · ${row.lastRun.whenLabel}.`}
            </p>
            {confirmingDelete && (
              <p className="muted">Deleting removes the workflow and the recording made for it, including the stored values.</p>
            )}
            {row.schedulePaused && (
              <div className="paused-schedule" role="status">
                <p className={`notice notice--warn`}>
                  This workflow's schedule is paused — a run failed and no more runs are scheduled until you resume it. Runs you missed while it
                  is paused are not fetched later.
                </p>
                {onResumeSchedule !== undefined && (
                  <button type="button" className="btn btn--small btn--release" onClick={() => onResumeSchedule(row.workflowId)}>
                    Resume schedule
                  </button>
                )}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
