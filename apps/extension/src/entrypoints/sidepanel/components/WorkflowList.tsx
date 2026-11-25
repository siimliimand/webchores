/**
 * Workflow list (task 4.12): one row per workflow — name, version chips with
 * approved / scheduled / active badges, last-run outcome + when, and the
 * actions: "Run now" (`run-on-demand`) and "Approve" (opens the approval
 * screen for the newest unapproved version). Restore-older-version is a
 * later concern and is intentionally absent.
 */

import type { WorkflowRow } from '../view-model'

export interface WorkflowListProps {
  rows: WorkflowRow[]
  onRunNow: (workflowId: string) => void
  onApprove: (workflowId: string, version: number) => void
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

export function WorkflowList({ rows, onRunNow, onApprove }: WorkflowListProps) {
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
                  title={hasActive ? 'Run this workflow now' : 'Approve a version first'}
                >
                  Run now
                </button>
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
          </li>
        )
      })}
    </ul>
  )
}
