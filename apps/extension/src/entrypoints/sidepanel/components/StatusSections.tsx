/**
 * Status sections (task 4.12): the current run, the pending questions
 * (ask-human renders the waiting message; sign-in waits render as
 * "needs sign-in" entries), and the queued runs in arrival order with the
 * "Engage hold" button (`engage-kill-switch`). While the device is held the
 * KillSwitchBanner above carries the Release button instead.
 *
 * ADD-WAITING-RUN-STOP (task 2.1): every waiting question row and every
 * queued row (held rows included — a held entry lives in the same queue)
 * carries a Stop action with the two-click inline confirm of design
 * decision 4, sent as `stop-run` through App (which owns the api call +
 * refresh). The current-run card is deliberately NOT stoppable here — the
 * kill switch banner owns the running run.
 *
 * add-ratings-and-autonomy (task 3.1): the current-run card gains a small
 * Flag action (`flag-run`) when `onFlagRun` is provided — a run you are
 * watching fetch the wrong thing can be marked wrong while it runs. The
 * FlagRunButton carries its own two-step confirm.
 */

import { useState, type JSX } from 'react'
import type { StatusSnapshot } from '../../../lib/protocol'
import { toActiveRunView, toPendingQuestions, toQueuedRuns, toSiteByWorkflow } from '../view-model'
import { failureKindLabel } from '../repair-logic'
import { FlagRunButton } from './FlagRunButton'

export interface StatusSectionsProps {
  snapshot: StatusSnapshot
  now: Date
  onEngageHold: () => void
  /** Sends `stop-run` for one waiting/queued run (App → api.ts → refresh). */
  onStopRun: (runId: string) => void
  /**
   * add-ratings-and-autonomy (task 3.1): flags the current run
   * (`flag-run`); absent = hidden. Resolves the inline error text, or null
   * when the flag was recorded.
   */
  onFlagRun?: (workflowId: string, runId: string, reason?: string) => Promise<string | null>
  /**
   * add-repair-flow (task 3.5): opens the repair view for one page-changed
   * wait (`{ kind: 'repair' }` row); absent = hidden — the STORE_THIN build
   * passes nothing (repair folds with the drafting routes).
   */
  onRepair?: (workflowId: string, runId: string) => void
}

export function StatusSections({ snapshot, now, onEngageHold, onStopRun, onFlagRun, onRepair }: StatusSectionsProps) {
  const activeRun = toActiveRunView(snapshot)
  // The raw active run (workflowId + runId) for the card's Flag action.
  const activeRunRaw = snapshot.activeRun
  // workflowId → primary site, so sign-in waits can say which site they are
  // joined to (task 6.2). Derived from the same snapshot, no extra I/O.
  const questions = toPendingQuestions(snapshot, toSiteByWorkflow(snapshot))
  const queued = toQueuedRuns(snapshot, now)
  // Two-click inline confirm, keyed by run id (one confirming row at a time).
  const [confirmingStopRunId, setConfirmingStopRunId] = useState<string | null>(null)

  /** The stop actions of design decision 4: Stop → Confirm stop / Keep. */
  const stopActions = (runId: string): JSX.Element =>
    confirmingStopRunId === runId ? (
      <span className="row-actions">
        <button
          type="button"
          className="btn btn--small btn--hold"
          onClick={() => {
            setConfirmingStopRunId(null)
            onStopRun(runId)
          }}
          title="End this run as stopped — it will not run again and will be reported as stopped by you"
        >
          Confirm stop
        </button>
        <button type="button" className="btn btn--small" onClick={() => setConfirmingStopRunId(null)}>
          Keep
        </button>
      </span>
    ) : (
      <button
        type="button"
        className="btn btn--small btn--hold"
        onClick={() => setConfirmingStopRunId(runId)}
        title="End this run — it will not run again and is reported as stopped by you"
      >
        Stop
      </button>
    )

  return (
    <>
      <section className="section" aria-label="Current run">
        <h2 className="section-title">Current run</h2>
        {activeRun === null ? (
          <p className="muted">Nothing running right now.</p>
        ) : (
          <div className="card run-card" data-run-status={activeRun.status}>
            <strong>{activeRun.workflowName}</strong>
            <span className="muted">
              {' '}
              — step {activeRun.stepNumber}
              {activeRun.stepTotal !== null ? ` of ${activeRun.stepTotal}` : ''}
            </span>
            <span className="chip chip--running">{activeRun.status}</span>
            {/* add-ratings-and-autonomy (task 3.1): subtle flag action on
                the running run (a watched run can be marked wrong live). */}
            {onFlagRun !== undefined && activeRunRaw !== null && (
              <FlagRunButton
                label="Flag"
                onFlag={(reason) => onFlagRun(activeRunRaw.workflowId, activeRunRaw.runId, reason)}
              />
            )}
          </div>
        )}
      </section>

      <section className="section" aria-label="Pending questions">
        <h2 className="section-title">Pending questions</h2>
        {questions.length === 0 ? (
          <p className="muted">No questions — nothing is waiting on you.</p>
        ) : (
          <ul className="questions">
            {questions.map((question) => (
              <li key={question.runId} className="card question-card">
                {question.kind === 'sign-in' ? (
                  <span className="chip chip--signin">needs sign-in</span>
                ) : question.kind === 'repair' ? (
                  <span className="chip chip--question">page changed</span>
                ) : (
                  <span className="chip chip--question">needs your answer</span>
                )}
                <div>
                  <strong>{question.workflowName}</strong>
                  <p className="question-message">{question.message}</p>
                  {question.kind === 'sign-in' && question.site !== null && (
                    <p className="muted question-hint">
                      {question.joinedRequest
                        ? `This run is joined to the open sign-in request for ${question.site}.`
                        : `Site: ${question.site}.`}
                    </p>
                  )}
                  {/* add-repair-flow (tasks 3.5/3.6): the row names the
                      classified failure when the snapshot carries it — a
                      `list-missing` watch failure reads exactly like the
                      repair view's header ("the list this watch reads is
                      gone"). */}
                  {question.kind === 'repair' && (
                    <p className="muted question-hint">
                      {question.repairStepId !== undefined ? `Step ${question.repairStepId} — ` : ''}
                      {question.repairKind !== undefined ? `The page changed: ${failureKindLabel(question.repairKind)}.` : 'The run waits until the step is repaired or the run is stopped.'}
                    </p>
                  )}
                  <p className="muted question-hint">
                    {question.kind === 'sign-in'
                      ? 'Sign in on the tab the workflow opened — the run resumes afterwards.'
                      : question.kind === 'repair'
                        ? 'Repair the step below, or stop the run.'
                        : 'Answer below once the panel supports answering; the run keeps its tab meanwhile.'}
                  </p>
                </div>
                <span className="row-actions">
                  {/* The repair offer (task 3.5): only for repair rows with
                      the callback wired (App hides it in the store build). */}
                  {question.kind === 'repair' && onRepair !== undefined && question.workflowId !== undefined && (
                    <button
                      type="button"
                      className="btn btn--small btn--primary"
                      onClick={() => onRepair(question.workflowId as string, question.runId)}
                      title="Open the repair view for this run"
                    >
                      Repair
                    </button>
                  )}
                  {stopActions(question.runId)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="section" aria-label="Queued runs">
        <div className="section-head">
          <h2 className="section-title">Queued runs</h2>
          {!snapshot.held && (
            <button type="button" className="btn btn--small btn--hold" onClick={onEngageHold} title="Hold all runs on this device (kill switch)">
              Engage hold
            </button>
          )}
        </div>
        {queued.length === 0 ? (
          <p className="muted">No runs queued.</p>
        ) : (
          <ol className="queue">
            {queued.map((run, index) => (
              <li key={run.runId} className="queue-item">
                <span className="muted queue-position">#{index + 1}</span>
                <strong>{run.workflowName}</strong>
                <span className="muted"> · {run.trigger} · queued {run.enqueuedLabel}</span>
                {stopActions(run.runId)}
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  )
}
