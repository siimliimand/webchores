/**
 * The workflow cards on Home (task 4.12, decision 035): the name, how the
 * workflow is doing in plain words, its last run, and the ONE thing to do
 * next — run it, or review it. Everything else is on the workflow's own
 * page (WorkflowDetails), which a click on the card opens.
 */

import { versionToReview, activeVersionOf, workflowState } from '../page-logic'
import type { WorkflowRow } from '../view-model'
import { Icon } from './Icon'
import { RunButton, WorkflowRunArea, type RunControls } from './WorkflowRunArea'

export interface WorkflowListProps extends RunControls {
  rows: WorkflowRow[]
  /** Opens the workflow's page. */
  onOpen: (workflowId: string) => void
  /** Opens the review (approval) screen for a version. */
  onApprove: (workflowId: string, version: number) => void
}

export function WorkflowList({ rows, onOpen, onApprove, ...controls }: WorkflowListProps) {
  return (
    <ul className="workflow-list" id="workflow-list">
      {rows.map((row) => {
        const state = workflowState(row)
        const review = versionToReview(row)
        const active = activeVersionOf(row)
        const failed = row.lastRun?.status === 'failed-and-notified'
        return (
          <li key={row.workflowId} className="workflow-row card">
            <div className="workflow-head">
              <button type="button" className="workflow-open" onClick={() => onOpen(row.workflowId)}>
                <span className="workflow-name">
                  <strong>{row.name}</strong>
                  <Icon name="next" />
                </span>
                <span className={`workflow-state workflow-state--${state.tone}`}>{state.text}</span>
              </button>
              {active !== null ? (
                <RunButton row={row} controls={controls} />
              ) : (
                review !== null && (
                  <button type="button" className="btn btn--primary" onClick={() => onApprove(row.workflowId, review)}>
                    Review
                  </button>
                )
              )}
            </div>

            <WorkflowRunArea row={row} controls={controls} />

            {active !== null && review !== null && (
              <p className="workflow-update">
                <span>A new version is ready.</span>
                <button type="button" className="btn btn--small btn--primary" onClick={() => onApprove(row.workflowId, review)}>
                  Review
                </button>
              </p>
            )}

            {(row.schedule !== undefined || row.lastRun !== null) && (
              <div className="workflow-facts">
                {row.schedule !== undefined && !row.schedulePaused && <p data-schedule>{row.schedule.text}</p>}
                {row.lastRun !== null && (
                  <p className="last-run">
                    Last run: {row.lastRun.statusLabel} · {row.lastRun.whenLabel}.{failed && row.lastRun.detail !== undefined && ` ${row.lastRun.detail}`}
                  </p>
                )}
              </div>
            )}
          </li>
        )
      })}
    </ul>
  )
}
