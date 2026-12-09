/**
 * The away summary card (task 2.3 — design decision 5 of
 * add-offline-aware-scheduling): "While your computer was off" — how many
 * missed occurrences ran late, were superseded and expired, one row per
 * processed occurrence. Works UNPAIRED: everything comes from the status
 * snapshot and the local run history, no backend anywhere.
 *
 * INTERACTIONS: a click anywhere on the card marks the summary seen (the
 * toolbar badge dot clears; the record stays until the next away period
 * replaces it). A click on an ITEM additionally expands that row in place
 * with the run's step log, fetched from run history via `get-run-log` (the
 * panel has no run-detail page).
 */

import { useState } from 'react'
import type { StepLogEntry } from '@bwa/interpreter'
import type { StatusSnapshot } from '../../../lib/protocol'
import { formatRelativeTime, toAwaySummaryView } from '../view-model'
import * as api from '../api'

export interface AwaySummarySectionProps {
  snapshot: StatusSnapshot
  now: Date
  /** Called after the summary was marked seen (App refreshes its poll). */
  onSeen: () => void
}

/** A run's log as loaded for the expansion; null = no answer / not found. */
type RunLog = StepLogEntry[] | null

export function AwaySummarySection({ snapshot, now, onSeen }: AwaySummarySectionProps) {
  const summary = snapshot.awaySummary
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null)
  const [logs, setLogs] = useState<Record<string, RunLog>>({})

  // No away period ever processed (or an older one was cleared): no card.
  if (summary === null) return null
  const view = toAwaySummaryView(summary, now)

  /** Card click: mark seen once; item clicks also fetch + expand the log. */
  const open = async (runId: string | null): Promise<void> => {
    if (!summary.seen) {
      await api.markAwaySummarySeen()
      onSeen()
    }
    if (runId !== null && logs[runId] === undefined) {
      const reply = await api.getRunLog(runId)
      const log = reply !== null && reply.found ? reply.log : null
      setLogs((prev) => ({ ...prev, [runId]: log }))
    }
    setExpandedRunId(runId)
  }

  return (
    <section className="section" aria-label="While your computer was off">
      <h2 className="section-title">While your computer was off</h2>
      <div
        className={`card away-card${summary.seen ? '' : ' away-card--unseen'}`}
        onClick={() => void open(null)}
      >
        <p className="away-counts">{view.countsLabel}</p>
        {view.items.length > 0 && (
          <ul className="away-items">
            {view.items.map((item) => {
              const log = logs[item.runId]
              return (
                <li key={item.runId} className="away-item">
                  <button
                    type="button"
                    className="btn btn--link away-item-toggle"
                    onClick={(event) => {
                      event.stopPropagation()
                      void open(item.runId)
                    }}
                  >
                    <span className={`chip chip--away-${item.kind}`}>{item.kindLabel}</span>
                    <strong>{item.workflowName}</strong>
                    <span className="muted"> · due {item.dueLabel}</span>
                  </button>
                  {expandedRunId === item.runId && (
                    <div className="away-item-log">
                      {log === undefined ? (
                        <p className="muted">Loading the run log…</p>
                      ) : log === null || log.length === 0 ? (
                        <p className="muted">
                          {log === null
                            ? 'The run log could not be loaded (it may have left the capped history).'
                            : 'No steps were executed for this run.'}
                        </p>
                      ) : (
                        <ol className="away-log-list">
                          {log.map((entry, index) => (
                            <li key={`${entry.stepId}-${index}`} className="away-log-entry">
                              <span className="muted">{index + 1}.</span> <code>{entry.stepId}</code> — {entry.status}
                              <span className="muted"> · started {formatRelativeTime(entry.startedAt, now)}</span>
                            </li>
                          ))}
                        </ol>
                      )}
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
        {!summary.seen && <p className="muted away-hint">Click to mark this summary as seen.</p>}
      </div>
    </section>
  )
}
