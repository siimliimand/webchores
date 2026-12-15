/**
 * The trial confirmation prompt (add-readiness-check task 3.3): after a
 * trial succeeds, the panel asks "Is this the right result?" SHOWING the
 * evidence — the input values, the saved file's name and size, the first
 * extracted values (design risk note: never just a button). Three answers:
 * confirm, reject, or "there are no other items". A thin renderer — every
 * decision and every line comes from the pure `trialPrompt` module.
 */

import { useEffect, useRef } from 'react'
import { TRIAL_ANSWER_LABELS, TRIAL_NO_OTHER_ITEMS_LABEL, TRIAL_QUESTION, trialPromptLines } from '../trialPrompt'
import type { TrialRunRecord } from '../../../lib/stores'

export interface TrialConfirmCardProps {
  /** The succeeded, still-unanswered trial the user is asked about. */
  trial: TrialRunRecord
  busy: boolean
  onConfirm: () => void
  onReject: () => void
  /** The alternative answer: record that there are no other items. */
  onNoOtherItems: () => void
}

export function TrialConfirmCard({ trial, busy, onConfirm, onReject, onNoOtherItems }: TrialConfirmCardProps) {
  const lines = trialPromptLines(trial)
  // The question arrives minutes after the click, in a long list: show it.
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => {
    card.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [trial.runId])
  return (
    <div ref={card} className="trial-confirm card" aria-label={`Trial result of ${trial.runId}`}>
      <h3 className="section-title">{TRIAL_QUESTION}</h3>
      <p className="muted">This trial run finished — check that it fetched what you expected.</p>
      <ul className="trial-confirm-lines">
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      <div className="actions">
        <button type="button" className="btn btn--primary" disabled={busy} onClick={onConfirm}>
          {TRIAL_ANSWER_LABELS.confirm}
        </button>
        <button type="button" className="btn" disabled={busy} onClick={onReject}>
          {TRIAL_ANSWER_LABELS.reject}
        </button>
      </div>
      <div className="actions">
        <button type="button" className="btn" disabled={busy} onClick={onNoOtherItems}>
          {TRIAL_NO_OTHER_ITEMS_LABEL}
        </button>
      </div>
    </div>
  )
}
