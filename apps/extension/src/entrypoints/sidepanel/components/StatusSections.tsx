/**
 * The runs of this device (task 4.12): the one running now, the ones that
 * wait for the user, and the ones up next, plus the stop-everything control
 * (`engage-kill-switch`). They are the Activity page; the waiting ones show
 * on Home too (`QuestionList`), because only the user can move them on.
 *
 * ADD-WAITING-RUN-STOP (task 2.1): every waiting and queued row (held rows
 * included) carries a Stop action with the two-click inline confirm of
 * design decision 4, sent as `stop-run` through App. The running run is
 * stopped with "Stop everything".
 *
 * add-ratings-and-autonomy (task 3.1): the running run can be flagged while
 * it runs, when `onFlagRun` is provided.
 */

import { useLedSetting } from '../use-led-setting'
import { useState } from 'react'
import type { StatusSnapshot } from '../../../lib/protocol'
import { describePausing, toActiveRunView, toPendingQuestions, toQueuedRuns, toSiteByWorkflow, type PendingQuestionView } from '../view-model'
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
  /** Ends the pause the active run is in ("Go on now"); absent = no button. */
  onGoOnNow?: () => void
  onFlagRun?: (workflowId: string, runId: string, reason?: string) => Promise<string | null>
  /**
   * add-repair-flow (task 3.5): opens the repair view for one page-changed
   * wait (`{ kind: 'repair' }` row); absent = hidden — the STORE_THIN build
   * passes nothing (repair folds with the drafting routes).
   */
  onRepair?: (workflowId: string, runId: string) => void
}

/** Stop → Confirm stop / Keep (design decision 4). */
function StopRun({ runId, onStopRun }: { runId: string; onStopRun: (runId: string) => void }) {
  const [confirming, setConfirming] = useState(false)
  if (!confirming) {
    return (
      <button type="button" className="btn btn--small btn--hold" onClick={() => setConfirming(true)} title="End this run — it will not run again and is reported as stopped by you">
        Stop
      </button>
    )
  }
  return (
    <span className="row-actions">
      <button
        type="button"
        className="btn btn--small btn--hold"
        onClick={() => {
          setConfirming(false)
          onStopRun(runId)
        }}
        title="End this run as stopped — it will not run again and will be reported as stopped by you"
      >
        Confirm stop
      </button>
      <button type="button" className="btn btn--small" onClick={() => setConfirming(false)}>
        Keep
      </button>
    </span>
  )
}

/** The waiting runs, one card each. */
export function QuestionList({ questions, onStopRun, onRepair }: { questions: PendingQuestionView[] } & Pick<StatusSectionsProps, 'onStopRun' | 'onRepair'>) {
  const led = useLedSetting()
  return (
    <ul className="questions">
      {questions.map((question) => (
        <li key={question.runId} className="card question-card">
          {question.kind === 'sign-in' ? (
            <span className="chip chip--signin" title="The site asked for a login. Sign in on the page, then the run continues">needs sign-in</span>
          ) : question.kind === 'repair' ? (
            <span className="chip chip--question" title="The page looks different from when it was recorded, so the workflow needs your help to continue">page changed</span>
          ) : (
            <span className="chip chip--question" title="The workflow is paused until you answer its question">needs your answer</span>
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
                  ? 'Repair the step, or stop the run.'
                  : 'The run keeps its tab open meanwhile. You can look at the page there, or stop the run.'}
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
                {led ? 'Fix it' : 'Repair'}
              </button>
            )}
            <StopRun runId={question.runId} onStopRun={onStopRun} />
          </span>
        </li>
      ))}
    </ul>
  )
}

export function StatusSections({ snapshot, now, onEngageHold, onStopRun, onGoOnNow, onFlagRun, onRepair }: StatusSectionsProps) {
  const activeRun = toActiveRunView(snapshot)
  // The raw active run (workflowId + runId) for the card's Flag action.
  const activeRunRaw = snapshot.activeRun
  // workflowId → primary site, so sign-in waits can say which site they are
  // joined to (task 6.2). Derived from the same snapshot, no extra I/O.
  const questions = toPendingQuestions(snapshot, toSiteByWorkflow(snapshot))
  const queued = toQueuedRuns(snapshot, now)

  return (
    <>
      <section className="section" aria-label="Current run">
        <h2 className="section-title">Running now</h2>
        {activeRun === null ? (
          <p className="muted">{questions.length + queued.length === 0 ? 'Nothing is running, and nothing is waiting.' : 'Nothing is running right now.'}</p>
        ) : (
          <div className="card run-card" data-run-status={activeRun.status}>
            <strong>{activeRun.workflowName}</strong>
            <span className="muted">
              {' '}
              — step {activeRun.stepNumber}
              {activeRun.stepTotal !== null ? ` of ${activeRun.stepTotal}` : ''}
            </span>
            <span className="chip chip--running" title="The state of the run that is under way right now">{activeRun.status}</span>
            {activeRun.pausing !== undefined && (
              <p className="muted" data-testid="pausing">
                {describePausing(activeRun.pausing)}{' '}
                {onGoOnNow !== undefined && (
                  <button type="button" className="btn" onClick={onGoOnNow}>Go on now</button>
                )}{' '}
                <StopRun runId={activeRun.runId} onStopRun={onStopRun} />
              </p>
            )}
            {/* add-ratings-and-autonomy (task 3.1): subtle flag action on
                the running run (a watched run can be marked wrong live). */}
            {onFlagRun !== undefined && activeRunRaw !== null && (
              <FlagRunButton
                label="Is something wrong?"
                onFlag={(reason) => onFlagRun(activeRunRaw.workflowId, activeRunRaw.runId, reason)}
              />
            )}
          </div>
        )}
      </section>

      {questions.length > 0 && (
        <section className="section" aria-label="Pending questions">
          <h2 className="section-title">Waiting for you</h2>
          <QuestionList questions={questions} onStopRun={onStopRun} onRepair={onRepair} />
        </section>
      )}

      {queued.length > 0 && (
        <section className="section" aria-label="Queued runs">
          <h2 className="section-title">Up next</h2>
          <ol className="queue">
            {queued.map((run, index) => (
              <li key={run.runId} className="card queue-item">
                <span className="muted queue-position">#{index + 1}</span>
                <span className="queue-text">
                  <strong>{run.workflowName}</strong>
                  <span className="muted">
                    {run.trigger === 'on-demand' ? 'started by you' : 'on schedule'} · {run.enqueuedLabel}
                  </span>
                </span>
                <StopRun runId={run.runId} onStopRun={onStopRun} />
              </li>
            ))}
          </ol>
        </section>
      )}

      {!snapshot.held && (
        <section className="stop-all" aria-label="Stop everything">
          <button type="button" className="btn btn--hold" onClick={onEngageHold}>
            Stop everything
          </button>
          <p className="muted">Ends the run that is going on. Nothing else starts until you resume.</p>
        </section>
      )}
    </>
  )
}
