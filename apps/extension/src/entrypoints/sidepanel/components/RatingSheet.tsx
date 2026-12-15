/**
 * The rating sheet (add-ratings-and-autonomy task 3.1, design decision 4):
 * shown when a workflow's latest terminal run asks for a verdict — a trial
 * run at level 0, or a flagged run. It lists the run's steps with their
 * results (lazy-loaded from run history via `get-run-log`, the same
 * expansion idiom as the away summary), asks good / needs a fix / wrong
 * with an optional note, and offers the Flag action for the same run.
 *
 * App owns the I/O through the callbacks; a good send dismisses the sheet
 * (the snapshot refresh that follows clears the row's `ratingRequest`).
 * "Not now" hides it for this panel session only — the run stays unrated,
 * and the honest wording says the device counts it as clean after 24
 * hours (design decision 4's silence rule).
 */

import { useEffect, useState } from 'react'
import type { StepLogEntry } from '@bwa/interpreter'
import { formatRelativeTime } from '../view-model'
import * as api from '../api'
import { FlagRunButton } from './FlagRunButton'

/** The verdicts the sheet can send (`rate-run`'s wire values). */
export type RatingVerdict = 'good' | 'needs-fix' | 'wrong'

export interface RatingSheetProps {
  workflowId: string
  workflowName: string
  runId: string
  /** Why the run asks: a level-0 trial run, or a flag (from the panel or the web app). */
  reason: 'trial-run' | 'flagged'
  /** The shared panel clock for the per-step relative times. */
  now: Date
  /** Sends `rate-run`; resolves the inline error text, or null when stored. */
  onRate: (verdict: RatingVerdict, note?: string) => Promise<string | null>
  /** Sends `flag-run` for this run (App → api.ts → refresh); same contract. */
  onFlag: (reason?: string) => Promise<string | null>
  /** Hides the sheet for this panel session (the snapshot would re-ask otherwise). */
  onDismiss: () => void
}

/** The sheet's title and one honest intro line per reason. */
export function ratingSheetCopy(reason: RatingSheetProps['reason']): { title: string; intro: string } {
  if (reason === 'trial-run') {
    return {
      title: 'Rate this trial run',
      intro: 'This workflow is on trial — every run asks you to judge it. Two clean runs move it up to Automatic.',
    }
  }
  return {
    title: 'A flag marked this run — what went wrong?',
    intro: 'A flag (from this panel or the web app) marked this run, and the workflow dropped one level. Tell the device what was wrong.',
  }
}

export function RatingSheet({ workflowName, runId, reason, now, onRate, onFlag, onDismiss }: RatingSheetProps) {
  const { title, intro } = ratingSheetCopy(reason)
  // The run's step log, lazy-loaded when the sheet opens (null = asked but
  // not found / no answer — the away summary's honest states).
  const [log, setLog] = useState<StepLogEntry[] | null | undefined>(undefined)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const reply = await api.getRunLog(runId)
      if (cancelled) return
      setLog(reply !== null && reply.found ? reply.log : null)
    })()
    return () => {
      cancelled = true
    }
  }, [runId])

  const rate = async (verdict: RatingVerdict): Promise<void> => {
    setBusy(true)
    const trimmed = note.trim()
    const failure = await onRate(verdict, trimmed === '' ? undefined : trimmed)
    setBusy(false)
    if (failure !== null) {
      setError(failure)
      return
    }
    onDismiss()
  }

  return (
    <div className="card rating-sheet" role="status" aria-label={title}>
      <div className="rating-sheet-head">
        <strong>{title}</strong>
        <button type="button" className="btn btn--small" onClick={onDismiss} disabled={busy}>
          Not now
        </button>
      </div>
      <p className="muted rating-sheet-intro">{intro}</p>
      <p className="muted rating-sheet-run">
        {workflowName}
      </p>

      <details className="rating-sheet-log">
        <summary>What it did, step by step</summary>
        <p className="muted">
          Run <code>{runId}</code>
        </p>
        {log === undefined ? (
          <p className="muted">Loading the run log…</p>
        ) : log === null || log.length === 0 ? (
          <p className="muted">
            {log === null
              ? 'The run log could not be loaded (it may have left the capped history).'
              : 'No steps were executed for this run.'}
          </p>
        ) : (
          <ol className="rating-sheet-steps">
            {log.map((entry, index) => (
              <li key={`${entry.stepId}-${index}`} className="rating-sheet-step">
                <span className="muted">{index + 1}.</span> <code>{entry.stepId}</code> — {entry.status}
                <span className="muted"> · started {formatRelativeTime(entry.startedAt, now)}</span>
              </li>
            ))}
          </ol>
        )}
      </details>

      <details className="rating-sheet-log">
        <summary>Add a note (optional)</summary>
        <label className="rating-sheet-note">
          What happened?
          <textarea
            className="field-input"
            value={note}
            rows={2}
            placeholder="Empty for none — a note on “wrong” also says the run should have stopped."
            onChange={(event) => setNote(event.target.value)}
            disabled={busy}
          />
        </label>
      </details>

      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}

      <div className="rating-sheet-actions">
        <button type="button" className="btn btn--primary btn--small" onClick={() => void rate('good')} disabled={busy}>
          Good
        </button>
        <button type="button" className="btn btn--small" onClick={() => void rate('needs-fix')} disabled={busy}>
          Needs a fix
        </button>
        <button type="button" className="btn btn--small" onClick={() => void rate('wrong')} disabled={busy}>
          Wrong
        </button>
        <span className="rating-sheet-flag">
          <FlagRunButton onFlag={onFlag} />
        </span>
      </div>
    </div>
  )
}
