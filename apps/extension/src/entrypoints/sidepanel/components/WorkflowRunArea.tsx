/**
 * What a "Run now" click leads to — how the run goes, why it was refused,
 * or the values it needs first. Shown where the button is: on the card and
 * on the workflow's page.
 */

import type { ReactNode } from 'react'
import type { WorkflowRow } from '../view-model'

export interface RunControls {
  onRunNow: (workflowId: string) => void
  /** Why a start was refused. */
  runNotice?: { workflowId: string; text: string } | null
  /** The workflow whose run was just asked for; no status has arrived yet. */
  runStarting?: string | null
  /** The open input form of one workflow. */
  runForm?: { workflowId: string; form: ReactNode } | null
}

function runNowOf(row: WorkflowRow, runStarting: string | null | undefined): WorkflowRow['runNow'] {
  return row.runNow ?? (runStarting === row.workflowId ? { kind: 'queued', text: 'Starting…' } : undefined)
}

export function RunButton({ row, controls }: { row: WorkflowRow; controls: RunControls }) {
  const runNow = runNowOf(row, controls.runStarting)
  return (
    <button
      type="button"
      className="btn btn--run"
      onClick={() => controls.onRunNow(row.workflowId)}
      disabled={runNow?.kind === 'running' || runNow?.kind === 'queued'}
    >
      Run now
    </button>
  )
}

export function WorkflowRunArea({ row, controls }: { row: WorkflowRow; controls: RunControls }) {
  const runNow = runNowOf(row, controls.runStarting)
  return (
    <>
      {runNow !== undefined && (
        <p className={`notice notice--${runNow.kind === 'waiting' ? 'warn' : 'info'}`} role="status" data-run-now={runNow.kind}>
          {runNow.text}
        </p>
      )}
      {controls.runNotice?.workflowId === row.workflowId && (
        <p className="notice notice--error" role="alert">
          {controls.runNotice.text}
        </p>
      )}
      {controls.runForm?.workflowId === row.workflowId && controls.runForm.form}
    </>
  )
}
