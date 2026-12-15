/**
 * Recordings section (task 4.5 list part + tasks 4.1/4.2/4.3 surfaces): one
 * row per stored recording — name, captured date, step count, domains, the
 * sign-in-suspended marker and the hasDraft marker — with the per-row
 * actions Open (review screen), Inspect (dev flag), Create draft, Replay
 * and Delete. A recording the guided AI builder made offers only Open and
 * Delete: the builder makes (and test-runs) the workflow itself.
 *
 * Replay (tasks 4.1/4.2): `recorder-replay` starts an ordinary on-demand
 * run; an accepted reply links to the run's report screen, and refusals
 * (not all-read-only etc.) render inline — task 4.2 surfaces HERE. A row's
 * LATEST run from the snapshot, when it carries the additive `replay` flag,
 * also offers the report. Delete confirms inline, then `recorder-delete`.
 *
 * I/O lives in api.ts; the section owns its rows + per-row feedback and
 * calls `onChanged` after every mutation so App refreshes (the poll and the
 * other sections follow).
 */

import { useCallback, useEffect, useState } from 'react'
import type { RecorderListRow, StatusSnapshot } from '../../../lib/protocol'
import { onboardingCopy } from '../../../onboarding/copy'
import { isWriteRefusal } from '../../../onboarding/write-refusal'
import { isReplayRun, toRecordingRows, type RecordingRowView } from '../view-model'
import * as api from '../api'

export interface RecordingsSectionProps {
  snapshot: StatusSnapshot
  now: Date
  /** Bumped by App after recorder mutations elsewhere (e.g. a fresh stop) — triggers a refetch. */
  reloadKey: number
  /** The dev-flag-gated Inspect action (task 4.4); hidden when false. */
  inspectEnabled: boolean
  onOpenReview: (workflowId: string) => void
  onOpenInspect: (workflowId: string) => void
  onOpenReplayReport: (workflowId: string, runId: string) => void
  /** Called after every successful mutation (App refreshes its poll). */
  onChanged: () => void
  /**
   * add-onboarding (task 2.4): opens the guide focused on the "what
   * version 1 can do" card — rendered ONLY next to a WRITE refusal in a
   * row's feedback (the draft/replay refusals; isWriteRefusal guards, so
   * placeholder/unrunnable/background-lost feedback stays unlinked).
   */
  onOpenWhatVersion1CanDo?: () => void
}

interface RowFeedback {
  kind: 'info' | 'error'
  text: string
  /** Fresh replay runId — adds a report link next to the text. */
  runId?: string
}

export function RecordingsSection({ snapshot, now, reloadKey, inspectEnabled, onOpenReview, onOpenInspect, onOpenReplayReport, onChanged, onOpenWhatVersion1CanDo }: RecordingsSectionProps) {
  // Raw reply rows; the view rows (with relative labels) derive from the
  // shared panel clock on every render.
  const [raw, setRaw] = useState<RecorderListRow[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<string, RowFeedback>>({})
  const [busyRow, setBusyRow] = useState<string | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const reply = await api.listRecordings()
    if (reply === null) {
      setLoadError('The background did not answer the recordings list — try again in a moment.')
      return
    }
    setLoadError(null)
    setRaw(reply.recordings)
  }, [])

  useEffect(() => {
    void load()
  }, [load, reloadKey])

  if (raw === null && loadError === null) {
    return (
      <section className="section" aria-label="Recordings">
        <p className="muted">Loading recordings…</p>
      </section>
    )
  }

  const rows = raw === null ? [] : toRecordingRows(raw, now)

  const withBusy = async (workflowId: string, action: () => Promise<void>): Promise<void> => {
    setBusyRow(workflowId)
    try {
      await action()
    } finally {
      setBusyRow(null)
    }
  }

  const createDraft = (workflowId: string): void => {
    void withBusy(workflowId, async () => {
      const reply = await api.createRecorderDraft(workflowId)
      if (reply === null) {
        setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'error', text: 'The background did not answer the draft creation.' } }))
        return
      }
      if (!reply.ok) {
        const problems = reply.errors ?? []
        setFeedback((prev) => ({
          ...prev,
          [workflowId]: {
            kind: 'error',
            text: problems.length === 0 ? 'The draft was refused.' : `Draft refused: ${problems.join(' · ')}`,
          },
        }))
        return
      }
      setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'info', text: 'Draft version created — review it on the Workflows tab.' } }))
      onChanged()
    })
  }

  const replay = (workflowId: string): void => {
    void withBusy(workflowId, async () => {
      const reply = await api.replayRecording(workflowId)
      if (reply === null) {
        setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'error', text: 'The background did not answer the replay.' } }))
        return
      }
      if (!reply.ok) {
        // Task 4.2 refusals surface HERE, inline: not all-read-only, an
        // unresolved placeholder, an unrunnable document.
        setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'error', text: reply.error ?? 'The replay was refused.' } }))
        return
      }
      if (reply.runId === undefined) {
        setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'info', text: 'Replay run accepted — the report appears under its workflow when it finishes.' } }))
        onChanged()
        return
      }
      setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'info', text: 'Replay run accepted.', runId: reply.runId } }))
      onChanged()
    })
  }

  const remove = (workflowId: string): void => {
    void withBusy(workflowId, async () => {
      const reply = await api.deleteRecording(workflowId)
      if (reply === null || !reply.ok) {
        setFeedback((prev) => ({ ...prev, [workflowId]: { kind: 'error', text: reply?.error ?? 'The recording could not be deleted.' } }))
        return
      }
      setConfirmingDelete(null)
      onChanged()
    })
  }

  return (
    <section className="section" aria-label="Recordings">
      {loadError !== null && (
        <p className="notice notice--error" role="alert">
          {loadError}
        </p>
      )}
      {rows !== null && rows.length === 0 && (
        <p className="empty">No recordings yet. Building a workflow makes one.</p>
      )}
      {rows.length > 0 && (
        <ul className="recording-list">
          {rows.map((row) => (
            <RecordingRow
              key={row.workflowId}
              row={row}
              snapshot={snapshot}
              inspectEnabled={inspectEnabled}
              busy={busyRow === row.workflowId}
              confirmingDelete={confirmingDelete === row.workflowId}
              feedback={feedback[row.workflowId] ?? null}
              onOpenReview={onOpenReview}
              onOpenInspect={onOpenInspect}
              onOpenReplayReport={onOpenReplayReport}
              onOpenWhatVersion1CanDo={onOpenWhatVersion1CanDo}
              onCreateDraft={() => createDraft(row.workflowId)}
              onReplay={() => replay(row.workflowId)}
              onDelete={() => remove(row.workflowId)}
              onCancelDelete={() => setConfirmingDelete(null)}
              onAskDelete={() => setConfirmingDelete(row.workflowId)}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* One row                                                            */
/* ------------------------------------------------------------------ */

interface RecordingRowProps {
  row: RecordingRowView
  snapshot: StatusSnapshot
  inspectEnabled: boolean
  busy: boolean
  confirmingDelete: boolean
  feedback: RowFeedback | null
  onOpenReview: (workflowId: string) => void
  onOpenInspect: (workflowId: string) => void
  onOpenReplayReport: (workflowId: string, runId: string) => void
  /** add-onboarding (task 2.4): the "what version 1 can do" link's target. */
  onOpenWhatVersion1CanDo?: () => void
  onCreateDraft: () => void
  onReplay: () => void
  onDelete: () => void
  onCancelDelete: () => void
  onAskDelete: () => void
}

function RecordingRow(props: RecordingRowProps) {
  const { row, snapshot } = props
  // The row's LATEST run, labelled when it is a replay (task 4.1): the
  // snapshot's lastRunPerWorkflow names it and its state carries the
  // additive `replay` flag.
  const lastRun = snapshot.lastRunPerWorkflow[row.workflowId]
  const lastRunIsReplay = isReplayRun(lastRun)
  const freshRunId = props.feedback?.runId

  return (
    <li className="workflow-row card recording-row" data-workflow-id={row.workflowId}>
      <div className="workflow-head">
        <strong>{row.name}</strong>
        <span className="row-actions">
          <button type="button" className="btn btn--small" onClick={() => props.onOpenReview(row.workflowId)}>
            Open
          </button>
          {props.inspectEnabled && (
            <button type="button" className="btn btn--small" onClick={() => props.onOpenInspect(row.workflowId)} title="Inspect recording and draft side by side (developer flag)">
              Inspect
            </button>
          )}
          {!row.guided && !row.hasDraft && (
            <button type="button" className="btn btn--primary btn--small" onClick={props.onCreateDraft} disabled={props.busy} title="Turn the recording into a draft workflow version">
              Create draft
            </button>
          )}
          {!row.guided && (
            <button type="button" className="btn btn--small" onClick={props.onReplay} disabled={props.busy} title="Replay the recording as a run">
              Replay
            </button>
          )}
          {props.confirmingDelete ? (
            <>
              <button type="button" className="btn btn--small btn--release" onClick={props.onDelete} disabled={props.busy}>
                Confirm delete
              </button>
              <button type="button" className="btn btn--small" onClick={props.onCancelDelete}>
                Keep
              </button>
            </>
          ) : (
            <button type="button" className="btn btn--small btn--hold" onClick={props.onAskDelete} disabled={props.busy}>
              Delete
            </button>
          )}
        </span>
      </div>

      <p className="muted">
        Captured {row.capturedLabel} · {row.stepCount} {row.stepCount === 1 ? 'step' : 'steps'} · {row.domains.join(', ')}
      </p>
      <p className="recording-chips">
        {row.signInSuspended && <span className="chip chip--signin" title="Recording paused while you signed in; nothing typed on login pages is stored">sign-in suspended</span>}
        {row.hasDraft && <span className="chip chip--approved" title="A draft workflow was built from this recording. Review and approve it before it can run">draft created</span>}
        {lastRunIsReplay && <span className="chip chip--running" title="The last run was a replay of this recording to check that it still works">replay</span>}
      </p>

      {(lastRunIsReplay || freshRunId !== undefined) && (
        <p className="recording-replay-line">
          {lastRunIsReplay && lastRun !== undefined && (
            <button type="button" className="btn btn--link" onClick={() => props.onOpenReplayReport(row.workflowId, lastRun.runId)}>
              View replay report
            </button>
          )}
          {freshRunId !== undefined && (
            <button type="button" className="btn btn--link" onClick={() => props.onOpenReplayReport(row.workflowId, freshRunId)}>
              View report of the run just started
            </button>
          )}
        </p>
      )}

      {props.feedback !== null && (
        <p className={`notice notice--${props.feedback.kind === 'error' ? 'error' : 'ok'}`} role="status">
          {props.feedback.text}
          {/* add-onboarding (task 2.4): only the WRITE refusals (a write or
              money-moving step refused the draft/replay) link the guide's
              "what version 1 can do" card; other feedback stays unlinked. */}
          {props.onOpenWhatVersion1CanDo !== undefined && isWriteRefusal(props.feedback.text) && (
            <>
              {' '}
              <button type="button" className="btn btn--link" onClick={props.onOpenWhatVersion1CanDo}>
                {onboardingCopy.whatVersion1CanDo.title}
              </button>
            </>
          )}
        </p>
      )}
      {props.confirmingDelete && (
        <p className="muted">Deleting removes the recording and its stored values from this device. The workflow is not touched.</p>
      )}
    </li>
  )
}
