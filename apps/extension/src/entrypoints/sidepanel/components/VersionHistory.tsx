/**
 * Version history view (task 2.3 of add-version-history-and-diff): every
 * stored version of one workflow, newest first — its note, approval state,
 * change-log entries — plus a compare-any-two section and the per-version
 * restore action.
 *
 * Restore routing is the PURE `planRestore` decision (the same guard the
 * store's `restoreVersion` enforces): an approved version restores directly
 * ("Restore vN"); a version never approved on this device routes to its
 * approval screen instead ("Review & approve vN") — nothing is scheduled
 * until it is approved (spec). App.tsx owns the I/O both ways, through the
 * `onRestore` callback; this component never messages the background.
 *
 * This module stays free of `#imports` / api.ts on purpose: the pure helper
 * (`restoreButtonLabel`) and the component must stay Node-testable via
 * renderToStaticMarkup (the ExportControl.tsx precedent). The rows derive
 * from the whole record via the view-model mappers — records carry the
 * documents, rows do not.
 */

import { useState } from 'react'
import { describeChange, diffWorkflows } from '@bwa/workflow-schema'
import type { WorkflowRecord } from '../../../lib/stores'
import { planRestore, toVersionHistoryRows } from '../view-model'

export interface VersionHistoryProps {
  /** The whole workflow record — versions, approvals, change log, docs. */
  record: WorkflowRecord
  /** The shared panel clock for every relative label of a render pass. */
  now: Date
  /** Restore (or open the approval screen for) one version. */
  onRestore: (version: number, plan: 'restore' | 'needs-approval') => void
  /** Back to the status view. */
  onDone: () => void
}

/** The per-plan restore button label (pure, tested). */
export function restoreButtonLabel(plan: 'restore' | 'needs-approval', version: number): string {
  return plan === 'restore' ? `Restore v${version}` : `Review & approve v${version}`
}

/** Why a restore click opens the approval screen instead of restoring. */
const RESTORE_NEEDS_APPROVAL_TITLE =
  'This version was never approved on this device, so it cannot be restored directly — reviewing it opens its approval screen.'

/** The change-log kinds in the panel's words. */
const CHANGE_LOG_LABELS: Record<WorkflowRecord['changeLog'][number]['kind'], string> = {
  imported: 'Imported',
  approved: 'Approved',
  declined: 'Declined',
  scheduled: 'Scheduled',
  unscheduled: 'Schedule removed',
  restored: 'Restored',
}

export function VersionHistory({ record, now, onRestore, onDone }: VersionHistoryProps) {
  const rows = toVersionHistoryRows(record, now)
  // The compare defaults name the two newest versions (A = the older of the
  // two, B = the newest) — the comparison the user most likely wants.
  const newest = rows[0]?.version
  const secondNewest = rows[1]?.version
  const [aVersion, setAVersion] = useState(() => String(secondNewest ?? newest ?? ''))
  const [bVersion, setBVersion] = useState(() => String(newest ?? ''))
  // null = nothing compared yet; [] = compared with no differences.
  const [compareLines, setCompareLines] = useState<string[] | null>(null)

  const handleCompare = (): void => {
    const aDoc = record.versions[Number(aVersion)]?.doc
    const bDoc = record.versions[Number(bVersion)]?.doc
    if (aDoc === undefined || bDoc === undefined) return
    const changes = diffWorkflows(aDoc, bDoc)
    // The sentences are phrased against B, the NEWER document — the same
    // rule the approval screen's diff follows.
    setCompareLines(changes.map((change) => describeChange(change, bDoc)))
  }

  return (
    <section className="history" aria-label="Version history">
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back to workflows
      </button>

      <h1 className="approval-title">
        “{record.name}” version history
      </h1>

      <ul className="history-rows">
        {rows.map((row) => {
          const plan = planRestore(record, row.version)
          return (
            <li key={row.version} className="history-row card">
              <div className="history-head">
                <span className="history-version">
                  <span className="version-number">v{row.version}</span>
                  {row.active && <span className="chip chip--active">active</span>}
                  {row.approved && <span className="chip chip--approved">approved</span>}
                </span>
                <button
                  type="button"
                  className="btn btn--small"
                  onClick={() => onRestore(row.version, plan)}
                  title={plan === 'needs-approval' ? RESTORE_NEEDS_APPROVAL_TITLE : undefined}
                >
                  {restoreButtonLabel(plan, row.version)}
                </button>
              </div>

              {/* The author's note as a TEXT node — markup shows literally
                  (the same rule the approval screen's note follows). */}
              {row.note !== null && <p className="history-note">{row.note}</p>}

              <p className="muted">
                Imported {row.importedLabel}
                {row.approvedLabel !== null ? ` · approved ${row.approvedLabel}` : ' · never approved on this device'}
              </p>

              {row.changes.length > 0 && (
                <ul className="history-log">
                  {row.changes.map((entry, index) => (
                    <li key={index} className="muted">
                      {CHANGE_LOG_LABELS[entry.kind]}
                      {entry.detail !== null ? ` — ${entry.detail}` : ''} · {entry.whenLabel}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          )
        })}
      </ul>

      <div className="history-compare">
        <h2 className="section-title">Compare versions</h2>
        <div className="history-compare-controls">
          <label>
            Compare A{' '}
            <select className="field-input" value={aVersion} onChange={(event) => setAVersion(event.target.value)}>
              {rows.map((row) => (
                <option key={row.version} value={row.version}>
                  v{row.version}
                </option>
              ))}
            </select>
          </label>
          <label>
            with B{' '}
            <select className="field-input" value={bVersion} onChange={(event) => setBVersion(event.target.value)}>
              {rows.map((row) => (
                <option key={row.version} value={row.version}>
                  v{row.version}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn btn--small" onClick={handleCompare}>
            Compare
          </button>
        </div>
        {compareLines !== null &&
          (compareLines.length === 0 ? (
            <p className="muted">No differences.</p>
          ) : (
            <ul className="history-compare-results">
              {compareLines.map((line, index) => (
                <li key={index}>{line}</li>
              ))}
            </ul>
          ))}
      </div>
    </section>
  )
}
