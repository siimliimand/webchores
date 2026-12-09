/**
 * Sign-in requests section (tasks 6.2 / 6.3): the open requests from the
 * status snapshot, oldest first. With two or more open, ONE grouped card
 * lists every site (spec: "Several sites grouped"); a single request
 * renders as its own card. Every site row — and the grouped card itself —
 * carries the "Bring window forward" button of design.md decision 10, sent
 * as `bring-window-forward` through App (which owns the api call + refresh).
 *
 * ADD-WAITING-RUN-STOP (task 2.1): every waiting run joined to a request
 * renders as its own row with a Stop action and the two-click inline confirm
 * of design decision 4, sent as `stop-run` — so a shared-site request can be
 * answered run by run without touching the others. A stopped run's row (and
 * the request itself, when it was the last one) disappears with the refresh
 * App performs after the send.
 *
 * Button feedback is optimistic (disabled + "Bringing…"/"Stopping…" while in
 * flight) and stays inline on both outcomes; nothing alerts.
 */

import { useState, type JSX } from 'react'
import type { OperationResult, StatusSnapshot } from '../../../lib/protocol'
import { toSignInRequestRows, toWaitingRunsBySite, type SignInRequestsView } from '../view-model'

export interface SignInRequestsSectionProps {
  snapshot: StatusSnapshot
  now: Date
  /**
   * Sends `bring-window-forward` (App → api.ts); resolves with the
   * background's reply, null when it did not answer.
   */
  onBringForward: (site?: string) => Promise<OperationResult | null>
  /**
   * Sends `stop-run` for one joined waiting run (App → api.ts); resolves
   * with the background's reply, null when it did not answer. The refresh
   * App performs after it removes the run's row (and the whole request when
   * it was the last run on the site).
   */
  onStopRun: (runId: string) => Promise<OperationResult | null>
}

/** Per-button state, keyed by site ('' = the grouped card's site-less send) or run id. */
type BringState =
  | { status: 'idle' }
  | { status: 'pending' }
  | { status: 'ok'; text: string }
  | { status: 'error'; text: string }

const ALL_SITES_KEY = ''

/** Reply → honest inline text; `null` = the background never answered. */
function feedbackFor(reply: OperationResult | null): { status: 'ok' | 'error'; text: string } {
  if (reply === null) {
    return { status: 'error', text: 'The background did not answer — the window was not brought forward.' }
  }
  if (!reply.ok) {
    return { status: 'error', text: reply.error ?? 'The window could not be brought forward.' }
  }
  return { status: 'ok', text: 'The automation window was brought forward.' }
}

/** Reply → honest inline text for a stop; `null` = the background never answered. */
function stopFeedbackFor(reply: OperationResult | null): { status: 'ok' | 'error'; text: string } {
  if (reply === null) {
    return { status: 'error', text: 'The background did not answer — the run was not stopped.' }
  }
  if (!reply.ok) {
    return { status: 'error', text: reply.error ?? 'The run could not be stopped.' }
  }
  return { status: 'ok', text: 'Run stopped.' }
}

export function SignInRequestsSection({ snapshot, now, onBringForward, onStopRun }: SignInRequestsSectionProps) {
  const view: SignInRequestsView = toSignInRequestRows(snapshot.signInRequests, now, toWaitingRunsBySite(snapshot))
  const [bring, setBring] = useState<Record<string, BringState>>({})
  const [stop, setStop] = useState<Record<string, BringState>>({})
  // Two-click inline confirm (design decision 4), keyed by run id.
  const [confirmingStopRunId, setConfirmingStopRunId] = useState<string | null>(null)

  if (view.sites.length === 0) return null

  const handleBring = (key: string, site: string | undefined): void => {
    setBring((current) => ({ ...current, [key]: { status: 'pending' } }))
    void (async () => {
      const reply = await onBringForward(site)
      const feedback = feedbackFor(reply)
      setBring((current) => ({
        ...current,
        [key]: feedback.status === 'ok' ? { status: 'ok', text: feedback.text } : { status: 'error', text: feedback.text },
      }))
    })()
  }

  const handleStop = (runId: string): void => {
    setStop((current) => ({ ...current, [runId]: { status: 'pending' } }))
    void (async () => {
      const reply = await onStopRun(runId)
      const feedback = stopFeedbackFor(reply)
      setStop((current) => ({
        ...current,
        [runId]: feedback.status === 'ok' ? { status: 'ok', text: feedback.text } : { status: 'error', text: feedback.text },
      }))
    })()
  }

  const stateFor = (states: Record<string, BringState>, key: string): BringState => states[key] ?? { status: 'idle' }

  const bringButton = (key: string, site: string | undefined, label: string): JSX.Element => {
    const state = stateFor(bring, key)
    return (
      <span className="signin-actions">
        <button
          type="button"
          className="btn btn--small"
          disabled={state.status === 'pending'}
          onClick={() => handleBring(key, site)}
          title="Bring the automation window to the front so you can sign in"
        >
          {state.status === 'pending' ? 'Bringing…' : label}
        </button>
        {state.status === 'ok' && <span className="signin-feedback signin-feedback--ok" role="status">{state.text}</span>}
        {state.status === 'error' && <span className="signin-feedback signin-feedback--error" role="alert">{state.text}</span>}
      </span>
    )
  }

  /** One joined run's Stop actions: Stop → Confirm stop / Keep, then inline feedback. */
  const stopActions = (runId: string): JSX.Element => {
    const state = stateFor(stop, runId)
    if (confirmingStopRunId === runId) {
      return (
        <span className="signin-actions">
          <button
            type="button"
            className="btn btn--small btn--hold"
            disabled={state.status === 'pending'}
            onClick={() => {
              setConfirmingStopRunId(null)
              handleStop(runId)
            }}
            title="End this run as stopped — the request stays open for the site's other waiting runs"
          >
            Confirm stop
          </button>
          <button type="button" className="btn btn--small" onClick={() => setConfirmingStopRunId(null)}>
            Keep
          </button>
        </span>
      )
    }
    return (
      <span className="signin-actions">
        <button
          type="button"
          className="btn btn--small btn--hold"
          disabled={state.status === 'pending'}
          onClick={() => setConfirmingStopRunId(runId)}
          title="End this run without waiting for the sign-in"
        >
          {state.status === 'pending' ? 'Stopping…' : 'Stop'}
        </button>
        {state.status === 'ok' && <span className="signin-feedback signin-feedback--ok" role="status">{state.text}</span>}
        {state.status === 'error' && <span className="signin-feedback signin-feedback--error" role="alert">{state.text}</span>}
      </span>
    )
  }

  return (
    <section className="section" aria-label="Sign-in requests">
      <h2 className="section-title">Sign-in requests</h2>
      <div className={`card signin-card${view.grouped ? ' signin-card--grouped' : ''}`}>
        <strong>{view.heading}</strong>
        <ul className="signin-rows">
          {view.sites.map((row) => (
            <li key={row.site} className="signin-row">
              <div>
                <strong>{row.site}</strong>
                <p className="muted signin-meta">
                  opened {row.openedAtLabel} · {row.waitingRunCount}{' '}
                  {row.waitingRunCount === 1 ? 'run' : 'runs'} waiting · {row.sourceLabel}
                </p>
                {/* One Stop row per joined run (add-waiting-run-stop task 2.1). */}
                {row.runs.length > 0 && (
                  <ul className="signin-runs">
                    {row.runs.map((run) => (
                      <li key={run.runId} className="signin-run">
                        <span>{run.workflowName}</span>
                        {stopActions(run.runId)}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              {bringButton(row.site, row.site, 'Bring window forward')}
            </li>
          ))}
        </ul>
        {view.grouped && <div className="signin-all">{bringButton(ALL_SITES_KEY, undefined, 'Bring window forward')}</div>}
      </div>
    </section>
  )
}
