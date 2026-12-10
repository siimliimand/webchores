/**
 * The Flag action for a run row (add-ratings-and-autonomy task 3.1): a
 * small text button that opens the two-step inline confirm (design
 * decision 4's shape: action → confirm / keep, no modal) with an OPTIONAL
 * reason input, then sends `flag-run` through its `onFlag` callback (App
 * owns the api call + the snapshot refresh).
 *
 * The confirm says what a flag does — it demotes the workflow one level
 * and asks for a rating — so the click is informed, and a failed send
 * renders its honest error inline. Used by the last-run line, the current
 * run card and the rating sheet, so every run row can flag its run.
 */

import { useState } from 'react'

export interface FlagRunButtonProps {
  /** Sends `flag-run`; resolves the inline error text, or null on success. */
  onFlag: (reason?: string) => Promise<string | null>
  /** Button label; default "Flag". */
  label?: string
  /** The muted line after a confirmed flag; default "Flagged.". */
  doneLabel?: string
}

export function FlagRunButton({ onFlag, label = 'Flag', doneLabel = 'Flagged.' }: FlagRunButtonProps) {
  // null = the button; string = the confirm step (the click's first half).
  const [confirming, setConfirming] = useState(false)
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState(false)

  if (done) return <span className="muted flag-run-done">{doneLabel}</span>

  if (!confirming) {
    return (
      <button
        type="button"
        className="btn btn--small"
        onClick={() => {
          setError(null)
          setConfirming(true)
        }}
        title="Mark this run as wrong — the workflow drops one level and the panel asks you what went wrong"
      >
        {label}
      </button>
    )
  }

  const confirm = async (): Promise<void> => {
    setBusy(true)
    const trimmed = reason.trim()
    const failure = await onFlag(trimmed === '' ? undefined : trimmed)
    setBusy(false)
    if (failure !== null) {
      setError(failure)
      return
    }
    setDone(true)
  }

  return (
    <span className="flag-run-confirm">
      <input
        className="field-input flag-run-reason"
        value={reason}
        placeholder="Why? (optional)"
        onChange={(event) => setReason(event.target.value)}
        disabled={busy}
      />
      <button type="button" className="btn btn--small btn--hold" onClick={() => void confirm()} disabled={busy}>
        Confirm flag
      </button>
      <button type="button" className="btn btn--small" onClick={() => setConfirming(false)} disabled={busy}>
        Keep
      </button>
      {error !== null && (
        <span className="flag-run-error" role="alert">
          {error}
        </span>
      )}
    </span>
  )
}
