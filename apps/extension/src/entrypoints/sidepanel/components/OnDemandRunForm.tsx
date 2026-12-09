/**
 * The on-demand run form (task 3.4, design decision 5 of
 * harden-run-correctness): one small field per declared workflow input,
 * prefilled with the values the NEXT scheduled occurrence would use
 * (computed by the pure `prefillValues` before the form opens). When the
 * resolved idempotency key already succeeded on this device, the Fetch
 * click turns into the dictated confirmation — "Already fetched on ….
 * Fetch again?" — and only an explicit confirm sends `rerun: true`.
 * Editing a value re-evaluates the prompt live (a changed month usually
 * clears it).
 */

import { useMemo, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { rerunPromptFor } from '../onDemand'
import type { RunRecord } from '../../../lib/stores'

export interface OnDemandRunFormProps {
  doc: WorkflowDocument
  /** The prefill (pure `prefillValues` result, computed when the form opened). */
  prefill: Record<string, string>
  /** The device's succeeded idempotency keys + run history (for the prompt). */
  succeededKeys: ReadonlySet<string>
  history: RunRecord[]
  busy: boolean
  onRun: (values: Record<string, string>, rerun: boolean) => void
  onCancel: () => void
}

export function OnDemandRunForm({ doc, prefill, succeededKeys, history, busy, onRun, onCancel }: OnDemandRunFormProps) {
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...prefill }))
  const [confirmed, setConfirmed] = useState(false)

  // The prompt follows the CURRENT values: a deliberate different month is
  // not a duplicate, so the question disappears as the user types.
  const prompt = useMemo(() => rerunPromptFor(doc, values, succeededKeys, history), [doc, values, succeededKeys, history])
  const needsConfirm = prompt !== null && !confirmed

  const declared = Object.entries(doc.inputs)

  return (
    <div className="on-demand-form card" aria-label={`Run ${doc.name} now`}>
      <h3 className="section-title">Run “{doc.name}” now</h3>
      <p className="muted">Prefilled with the values the next scheduled occurrence would use — change them to fetch something specific.</p>
      {declared.length === 0 && <p className="muted">This workflow takes no inputs.</p>}
      <div className="on-demand-fields">
        {declared.map(([name, input]) => (
          <label key={name} className="on-demand-field">
            <span>{name}</span>
            <input
              className="field-input"
              type="text"
              value={values[name] ?? ''}
              placeholder={input.default === undefined ? 'required' : String(input.default)}
              onChange={(event) => {
                const next = { ...values, [name]: event.target.value }
                setValues(next)
                setConfirmed(false)
              }}
            />
          </label>
        ))}
      </div>

      {prompt !== null && (
        <p className={`notice notice--${needsConfirm ? 'warn' : 'info'}`} role="status">
          {prompt}
        </p>
      )}

      <div className="actions">
        {needsConfirm ? (
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => setConfirmed(true)}>
            Fetch again
          </button>
        ) : (
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => onRun(values, prompt !== null)}>
            Fetch
          </button>
        )}
        <button type="button" className="btn" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  )
}
