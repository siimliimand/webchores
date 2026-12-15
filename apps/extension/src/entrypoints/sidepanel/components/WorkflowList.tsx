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
 *
 * add-ratings-and-autonomy (tasks 1.x display + 3.1): each row shows its
 * autonomy LEVEL as a chip (`autonomyLabel`), and the last-run line gains
 * a small Flag action (`flag-run`) when the row knows the run's id.
 */

import { useState, type ReactNode } from 'react'
import { ScheduleForm } from './ScheduleForm'
import { autonomyLabel, type WorkflowRow } from '../view-model'
import { planPrompt, UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'
import { validateRenameName } from '../settings-logic'
import { FlagRunButton } from './FlagRunButton'

export interface WorkflowListProps {
  rows: WorkflowRow[]
  onRunNow: (workflowId: string) => void
  /** Why a start was refused, shown on that workflow's row. */
  runNotice?: { workflowId: string; text: string } | null
  /** Save when a workflow runs by itself (null = never); resolves to the refusal, or null. Absent = hidden. */
  onSetSchedule?: (workflowId: string, cron: string | null) => Promise<string | null>
  /** The workflow whose run was just asked for; no status has arrived yet. */
  runStarting?: string | null
  /** The open input form of one workflow, shown on its row. */
  runForm?: { workflowId: string; form: ReactNode } | null
  onApprove: (workflowId: string, version: number) => void
  /** Resume a paused schedule (task 3.3); absent = hidden. */
  onResumeSchedule?: (workflowId: string) => void
  /** Toggle the per-workflow success notices (task 6.1); absent = hidden. */
  onToggleSuccessNotices?: (workflowId: string, enabled: boolean) => void
  /** Open the version history view (add-version-history-and-diff task 2.3); absent = hidden. */
  onHistory?: (workflowId: string) => void
  /** Open the readiness view (add-readiness-check tasks 4.1–4.2); absent = hidden. */
  onReadiness?: (workflowId: string) => void
  /**
   * add-guided-builder (task 4.2): the row's Edit action opens the edit
   * view (a request box; a stored draft reviews through the approval
   * screen). Absent = hidden, so existing renders stay valid.
   */
  onEdit?: (workflowId: string) => void
  /**
   * The rename control (the `workflow-rename` direct settings message —
   * the session/protocol task's new seam; design decision 8's "the name
   * stays a direct control"). Two-step inline, the delete confirm's
   * pattern: Rename → input + Save/Cancel. Absent = hidden.
   */
  onRename?: (workflowId: string, name: string) => void
  /** Dev-flag-gated (recorderInspect) delete-with-recording action; absent = hidden. */
  onDeleteWorkflow?: (workflowId: string) => void
  /**
   * add-ratings-and-autonomy (task 3.1): flags the workflow's last run
   * (`flag-run`, two-step confirm inside FlagRunButton); absent = hidden.
   * Resolves the inline error text, or null when the flag was recorded.
   */
  onFlagLastRun?: (workflowId: string, runId: string, reason?: string) => Promise<string | null>
  /**
   * add-billing (task 4.2): the cached plan + entitlements + Billing link
   * (null before the first read). While the cached entitlements say the
   * plan lacks email notices, every row whose success-notices toggle is ON
   * shows the upgrade prompt under it — the prompt appears at the moment
   * the toggle is turned on (the click persists the preference, the refresh
   * flips `successNotices`, the line appears) and stays until the toggle is
   * turned off or the plan changes. Nothing is blocked: the toggle works,
   * the workflow keeps running, and the notices simply cannot send until
   * the plan covers them.
   */
  planState?: PlanPanelState | null
}

/** The autonomy chip's title per level (honest, plain — the ladder's meaning). */
const AUTONOMY_TITLES: Record<number, string> = {
  0: 'On trial — approved and working; you hear about every run until two have gone well',
  2: 'Automatic — runs run on schedule with success notices; a failure or flag drops it one level',
  3: 'Quiet — earned by five clean runs; only failure, sign-in and missed-run notices are sent',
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

export function WorkflowList({ rows, onRunNow, runNotice = null, runStarting = null, runForm = null, onSetSchedule, onApprove, onResumeSchedule, onToggleSuccessNotices, onHistory, onReadiness, onEdit, onRename, onDeleteWorkflow, onFlagLastRun, planState = null }: WorkflowListProps) {
  // Two-click inline confirm for the delete-with-recording action.
  const [schedulingId, setSchedulingId] = useState<string | null>(null)
  const [confirmingDeleteId, setConfirmingDeleteId] = useState<string | null>(null)
  // The rename control's two-step inline state (the same affordance): the
  // row being renamed and its draft name.
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  // add-billing: the email-notices prompt, resolved once per render — it is
  // null unless the device is PAIRED and the cached entitlements say the
  // plan lacks email notices (local-only mode never prompts).
  const noticesPrompt = planPrompt(planState, 'emailNotices')
  if (rows.length === 0) {
    return (
      <p className="empty">No workflows imported yet.</p>
    )
  }
  return (
    <ul className="workflow-list" id="workflow-list">
      {rows.map((row) => {
        const newest = row.newestUnapprovedVersion
        const runNow = row.runNow ?? (runStarting === row.workflowId ? ({ kind: 'queued', text: 'Starting…' } as const) : undefined)
        const hasActive = row.versions.some((version) => version.active)
        const confirmingDelete = onDeleteWorkflow !== undefined && confirmingDeleteId === row.workflowId
        return (
          <li key={row.workflowId} className="workflow-row card">
            <div className="workflow-head">
              <strong>{row.name}</strong>
              {/* add-ratings-and-autonomy (task 1.x display): the autonomy
                  level chip — grey for Draft, green for Automatic / Quiet
                  (the muted chip vocabulary). Absent level → nothing. */}
              {row.level !== undefined && (
                <span
                  className={`chip chip--autonomy chip--autonomy-${row.level}`}
                  title={AUTONOMY_TITLES[row.level] ?? "The workflow's autonomy level"}
                >
                  {autonomyLabel(row.level)}
                </span>
              )}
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
                  disabled={!hasActive || runNow?.kind === 'running' || runNow?.kind === 'queued'}
                  title={hasActive ? 'Run this workflow now' : 'Approve a version first'}
                >
                  Run now
                </button>
                {onSetSchedule !== undefined && (
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => setSchedulingId(schedulingId === row.workflowId ? null : row.workflowId)}
                    disabled={!hasActive}
                    title={hasActive ? 'Choose when this workflow runs by itself' : 'Approve a version first'}
                  >
                    Schedule
                  </button>
                )}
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
                {onReadiness !== undefined && (
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => onReadiness(row.workflowId)}
                    title="The readiness checklist — what must pass before scheduling, and the fix for each open item"
                  >
                    Readiness
                  </button>
                )}
                {onEdit !== undefined && (
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => onEdit(row.workflowId)}
                    title="Request a change in your own words — a stored draft reviews through the approval screen"
                  >
                    Edit
                  </button>
                )}
                {onRename !== undefined && (
                  <button
                    type="button"
                    className="btn btn--small"
                    data-rename-button
                    onClick={() => {
                      setRenamingId(row.workflowId)
                      setRenameValue(row.name)
                    }}
                    title="Rename this workflow (a direct change — no AI involved)"
                  >
                    Rename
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

            {row.schedule !== undefined && !row.schedulePaused && (
              <p className="muted" data-schedule>
                {row.schedule.text}
              </p>
            )}
            {onSetSchedule !== undefined && schedulingId === row.workflowId && (
              <ScheduleForm
                name={row.name}
                trigger={row.schedule?.trigger}
                onSave={(cron) => onSetSchedule(row.workflowId, cron)}
                onClose={() => setSchedulingId(null)}
              />
            )}
            {runNow !== undefined && (
              <p className={`notice notice--${runNow.kind === 'waiting' ? 'warn' : 'ok'}`} role="status" data-run-now={runNow.kind}>
                {runNow.text}
              </p>
            )}
            {runNotice?.workflowId === row.workflowId && (
              <p className="notice notice--error" role="alert">
                {runNotice.text}
              </p>
            )}
            {runForm?.workflowId === row.workflowId && runForm.form}

            {/* The rename control's inline form (the delete confirm's
                two-step pattern): Save disabled until the name is valid —
                a direct settings change, no AI involved. */}
            {onRename !== undefined && renamingId === row.workflowId && (
              <form
                className="rename-form"
                data-rename-form
                onSubmit={(event) => {
                  event.preventDefault()
                  if (!validateRenameName(renameValue, row.name).ok) return
                  onRename(row.workflowId, renameValue.trim())
                  setRenamingId(null)
                }}
              >
                <input
                  type="text"
                  className="field-input"
                  aria-label={`New name for ${row.name}`}
                  value={renameValue}
                  onChange={(event) => setRenameValue(event.target.value)}
                />
                <div className="row-actions">
                  <button type="submit" className="btn btn--small btn--primary" data-rename-save disabled={!validateRenameName(renameValue, row.name).ok}>
                    Save name
                  </button>
                  <button
                    type="button"
                    className="btn btn--small"
                    onClick={() => {
                      setRenamingId(null)
                      setRenameValue('')
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}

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

            {/* add-ratings-and-autonomy (task 3.1): the last-run line's
                subtle Flag action — same two-step confirm as every flag,
                hidden when the caller did not pass the send or the row has
                no run id (older snapshot literals). */}
            <div className="last-run-line">
              <p className="last-run muted">
                {row.lastRun === null
                  ? 'Never run.'
                  : `Last run: ${row.lastRun.statusLabel} · ${row.lastRun.whenLabel}.`}
                {row.lastRun?.detail !== undefined && ` ${row.lastRun.detail}`}
              </p>
              {onFlagLastRun !== undefined && row.lastRun?.runId !== undefined && (
                <FlagRunButton onFlag={(reason) => onFlagLastRun(row.workflowId, row.lastRun?.runId ?? '', reason)} />
              )}
            </div>
            {/* add-watch-workflows (task 3.4): the Watch block — baseline
                date, last check and the latest new items, all read from the
                device's watch store (never the server). Present only when a
                check has committed. */}
            {row.watch !== undefined && (
              <div className="watch-status" role="status">
                {row.watch.baselineLabel !== null && <p className="muted">{row.watch.baselineLabel}.</p>}
                {row.watch.lastCheckLabel !== null && <p className="muted">{row.watch.lastCheckLabel}.</p>}
                {row.watch.latestNewItems.length > 0 && (
                  <div>
                    <p className="muted">Latest new items{row.watch.latestNewLabel !== null ? ` (${row.watch.latestNewLabel})` : ''}:</p>
                    <ul className="watch-new-items">
                      {row.watch.latestNewItems.slice(0, 5).map((item, index) => (
                        <li key={index}>{item}</li>
                      ))}
                    </ul>
                    {row.watch.latestNewItems.length > 5 && <p className="muted">and {row.watch.latestNewItems.length - 5} more.</p>}
                  </div>
                )}
              </div>
            )}
            {confirmingDelete && (
              <p className="muted">Deleting removes the workflow and the recording made for it, including the stored values.</p>
            )}
            {/* add-billing (task 4.2, email notices at the choice point): the
                prompt under every row whose success-notices toggle is ON
                while the plan lacks the entitlement — visible the moment the
                toggle is turned on, gone when it is turned off or upgraded. */}
            {noticesPrompt !== null && row.successNotices && (
              <p className="notice notice--warn" role="note" data-plan-prompt="emailNotices">
                {noticesPrompt.text}
                {noticesPrompt.url !== null && (
                  <>
                    {' '}
                    <a href={noticesPrompt.url} target="_blank" rel="noreferrer">
                      {UPGRADE_LINK_LABEL}
                    </a>
                  </>
                )}
              </p>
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
