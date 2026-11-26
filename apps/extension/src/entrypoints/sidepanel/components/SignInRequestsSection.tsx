/**
 * Sign-in requests section (tasks 6.2 / 6.3): the open requests from the
 * status snapshot, oldest first. With two or more open, ONE grouped card
 * lists every site (spec: "Several sites grouped"); a single request
 * renders as its own card. Every site row — and the grouped card itself —
 * carries the "Bring window forward" button of design.md decision 10, sent
 * as `bring-window-forward` through App (which owns the api call + refresh).
 *
 * Button feedback is optimistic (disabled + "Bringing…" while in flight)
 * and stays inline on both outcomes; nothing alerts.
 */

import { useState, type JSX } from 'react'
import type { OperationResult, StatusSnapshot } from '../../../lib/protocol'
import { toSignInRequestRows } from '../view-model'

export interface SignInRequestsSectionProps {
  snapshot: StatusSnapshot
  now: Date
  /**
   * Sends `bring-window-forward` (App → api.ts); resolves with the
   * background's reply, null when it did not answer.
   */
  onBringForward: (site?: string) => Promise<OperationResult | null>
}

/** Per-button state, keyed by site ('' = the grouped card's site-less send). */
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

export function SignInRequestsSection({ snapshot, now, onBringForward }: SignInRequestsSectionProps) {
  const view = toSignInRequestRows(snapshot.signInRequests, now)
  const [bring, setBring] = useState<Record<string, BringState>>({})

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

  const stateFor = (key: string): BringState => bring[key] ?? { status: 'idle' }

  const button = (key: string, site: string | undefined, label: string): JSX.Element => {
    const state = stateFor(key)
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
              </div>
              {button(row.site, row.site, 'Bring window forward')}
            </li>
          ))}
        </ul>
        {view.grouped && <div className="signin-all">{button(ALL_SITES_KEY, undefined, 'Bring window forward')}</div>}
      </div>
    </section>
  )
}
