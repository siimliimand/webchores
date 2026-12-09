/**
 * Replay report (task 4.1 report part): one replay run's per-step report —
 * step id/type vocabulary of the run log (`get-run-log`), each step's
 * status, which locator matched, which declared checks passed or failed,
 * and the fallback-locator warnings. Runs started from a recording carry
 * the additive `replay` flag; this screen is opened from a recording row,
 * so the heading labels the run "replay".
 *
 * The log mapping is pure (view-model.ts `toReplayReportRows`, tested);
 * this component loads the run log and renders it — same expansion pattern
 * as the away summary's run-log list.
 */

import { useCallback, useEffect, useState } from 'react'
import type { StepLogEntry } from '@bwa/interpreter'
import { statusLabel, toReplayReportRows } from '../view-model'
import * as api from '../api'

export interface ReplayReportProps {
  workflowId: string
  runId: string
  onDone: () => void
}

export function ReplayReport({ workflowId, runId, onDone }: ReplayReportProps) {
  const [log, setLog] = useState<StepLogEntry[] | null>(null)
  const [found, setFound] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const reply = await api.getRunLog(runId)
    if (reply === null) {
      setError('The background did not answer — the run log could not be loaded.')
      return
    }
    setError(null)
    setFound(reply.found)
    setLog(reply.log)
  }, [runId])

  useEffect(() => {
    void load()
  }, [load])

  const rows = log === null ? [] : toReplayReportRows(log)

  return (
    <section className="replay-report" aria-label={`Replay report ${runId}`}>
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back to workflows
      </button>
      <h1 className="approval-title">
        Replay report <span className="chip chip--running">replay</span>
      </h1>
      <p className="muted">
        Workflow {workflowId} · run <code>{runId}</code>
      </p>

      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}

      {log !== null && !found && (
        <p className="muted">This run has left the capped run history — the report is no longer available.</p>
      )}
      {log !== null && found && log.length === 0 && <p className="muted">No steps were executed for this run.</p>}

      {rows.length > 0 && (
        <ol className="replay-steps">
          {rows.map((row, index) => (
            <li key={`${row.stepId}-${index}`} className="replay-step card">
              <p>
                <span className="muted">{index + 1}.</span> <code>{row.stepId}</code>{' '}
                <span className={`chip replay-chip--${row.status}`}>{row.status}</span>
                {row.locatorMatched !== null && (
                  <span className="muted">
                    {' '}
                    · matched <code>{row.locatorMatched}</code>
                  </span>
                )}
              </p>
              {row.checks.length > 0 && (
                <ul className="replay-checks">
                  {row.checks.map((check, checkIndex) => (
                    <li key={`${check.check}-${checkIndex}`} className={check.passed ? 'replay-check replay-check--pass' : 'replay-check replay-check--fail'}>
                      {check.passed ? '✓' : '✗'} {check.check}
                      {check.expected !== null ? ` — expected "${check.expected}"` : ''}
                    </li>
                  ))}
                </ul>
              )}
              {row.warnings.length > 0 && (
                <ul className="replay-warnings">
                  {row.warnings.map((warning, warningIndex) => (
                    <li key={warningIndex} className="muted">
                      ⚠ {warning}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
        </ol>
      )}
      <p className="muted">Statuses use the run vocabulary (e.g. {statusLabel('succeeded')}).</p>
    </section>
  )
}
