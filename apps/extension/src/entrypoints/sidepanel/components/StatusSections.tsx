/**
 * Status sections (task 4.12): the current run, the pending questions
 * (ask-human renders the waiting message; sign-in waits render as
 * "needs sign-in" entries), and the queued runs in arrival order with the
 * "Engage hold" button (`engage-kill-switch`). While the device is held the
 * KillSwitchBanner above carries the Release button instead.
 */

import type { StatusSnapshot } from '../../../lib/protocol'
import { toActiveRunView, toPendingQuestions, toQueuedRuns, toSiteByWorkflow } from '../view-model'

export interface StatusSectionsProps {
  snapshot: StatusSnapshot
  now: Date
  onEngageHold: () => void
}

export function StatusSections({ snapshot, now, onEngageHold }: StatusSectionsProps) {
  const activeRun = toActiveRunView(snapshot)
  // workflowId → primary site, so sign-in waits can say which site they are
  // joined to (task 6.2). Derived from the same snapshot, no extra I/O.
  const questions = toPendingQuestions(snapshot, toSiteByWorkflow(snapshot))
  const queued = toQueuedRuns(snapshot, now)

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
                  <p className="muted question-hint">
                    {question.kind === 'sign-in'
                      ? 'Sign in on the tab the workflow opened — the run resumes afterwards.'
                      : 'Answer below once the panel supports answering; the run keeps its tab meanwhile.'}
                  </p>
                </div>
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
              </li>
            ))}
          </ol>
        )}
      </section>
    </>
  )
}
