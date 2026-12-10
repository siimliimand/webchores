/**
 * The approval screen's test-case section (add-ratings-and-autonomy task
 * 4.1, UI half): before approval, the version is replayed read-only
 * against every ACTIVE saved test case. On mount the section starts the
 * gate ONCE (`run-version-gate`) and then polls `get-version-gate` on the
 * same cadence as the panel's status poll — stopping when no case is
 * pending or running anymore (cached verdicts cannot change on their own).
 *
 * Each case renders as a row: its origin and captured date (from the
 * device's case records, fetched once through `get-autonomy-history` — the
 * gate reply carries only ids + statuses), a status chip with the fail's
 * detail VERBATIM, and a Retire action (two-step confirm with a REQUIRED
 * reason → `retire-test-case`; a stale `ok: false` says the case was
 * already retired). `canApprove` is reported upward on every answer so the
 * screen keeps Approve disabled while any case fails or runs.
 *
 * Every DECISION (labels, keep-polling, reason validation) lives in
 * approval-logic.ts; this component owns the sends and the interval.
 */

import { useEffect, useRef, useState } from 'react'
import type { VersionGateCaseStatus } from '../../../host/versionGate'
import type { TestCaseRecord } from '../../../lib/stores'
import {
  GATE_APPROVAL_BLOCKED_LINE,
  GATE_PENDING_LINE,
  RETIRE_STALE_LINE,
  gateStillRunning,
  gateStatusLabel,
  retireReasonError,
} from '../approval-logic'
import { formatRelativeTime } from '../view-model'
import * as api from '../api'

/** Same cadence as the panel's status poll (App.tsx POLL_INTERVAL_MS). */
const GATE_POLL_INTERVAL_MS = 2_000

export interface VersionGateSectionProps {
  workflowId: string
  version: number
  /** Reports the latest `canApprove` on every gate answer (Approve reads disabled until true). */
  onCanApprove?: (canApprove: boolean) => void
}

/** The case origins in the panel's words ("from a failed run"). */
const CASE_ORIGIN_LABELS: Record<TestCaseRecord['origin'], string> = {
  'failed-run': 'from a failed run',
  'needs-fix': 'from a run rated needs-a-fix',
  wrong: 'from a run rated wrong',
}

export function VersionGateSection({ workflowId, version, onCanApprove }: VersionGateSectionProps) {
  // null = not answered yet; the poll fills it (and keeps filling while
  // any case is pending/running).
  const [cases, setCases] = useState<VersionGateCaseStatus[] | null>(null)
  const [canApprove, setCanApprove] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The honest summary of the run-version-gate answer ("Replaying 3 …").
  const [startedLine, setStartedLine] = useState<string | null>(null)
  // caseId → the case record's display facts (origin, captured when, problem).
  const [caseMeta, setCaseMeta] = useState<Record<string, TestCaseRecord>>({})
  // The per-case retire confirm (one confirming row at a time).
  const [confirmingCaseId, setConfirmingCaseId] = useState<string | null>(null)
  const [retireReason, setRetireReason] = useState('')
  const [retireBusy, setRetireBusy] = useState(false)
  const [retireError, setRetireError] = useState<string | null>(null)
  const now = new Date()

  // Mirror of `cases` for the interval's stop check (the effect below must
  // not re-arm when cases change — that would restart the gate).
  const casesRef = useRef<VersionGateCaseStatus[] | null>(null)
  casesRef.current = cases
  // The start send is NOT idempotent (it enqueues one replay per case), so
  // it must fire once per OPEN SCREEN — also across StrictMode's dev-only
  // simulated remount, whose cleanup re-runs this effect. A ref survives
  // that remount; a fresh screen (new workflowId/version) remounts the
  // whole section, so this is exactly the once-per-open scope.
  const startedRef = useRef(false)

  // The gate lifecycle: start once, then poll. Both sends ride one effect
  // keyed by the screen's (workflowId, version) — the section remounts per
  // approval screen, so "once" means once per open screen.
  useEffect(() => {
    let cancelled = false
    const poll = async (): Promise<void> => {
      const reply = await api.getVersionGate(workflowId, version)
      if (cancelled) return
      if (reply === null) {
        setError('The background did not answer — the saved test cases could not be checked.')
        setCanApprove(false)
        onCanApprove?.(false)
        return
      }
      setError(reply.error ?? null)
      setCases(reply.cases)
      setCanApprove(reply.canApprove)
      onCanApprove?.(reply.canApprove)
    }
    if (!startedRef.current) {
      startedRef.current = true
      void (async () => {
        const started = await api.runVersionGate(workflowId, version)
        if (cancelled) return
        if (started === null) {
          setStartedLine(null) // no answer: the poll below still shows the truth
        } else if (started.started + started.skipped === 0) {
          setStartedLine('No saved test cases for this workflow — nothing to replay.')
        } else if (started.started === 0) {
          setStartedLine(`All ${started.skipped} saved test cases were already answered for this version — showing the stored results.`)
        } else {
          setStartedLine(
            `Replaying ${started.started} saved test case${started.started === 1 ? '' : 's'} read-only` +
              (started.skipped > 0 ? ` (${started.skipped} already answered).` : '.'),
          )
        }
      })()
    }
    void poll()
    const timer = setInterval(() => {
      // Stop once nothing is pending or running: cached verdicts cannot
      // change without a new action (a re-opened screen restarts this).
      // A not-yet-answered gate (null) keeps polling.
      void poll().then(() => {
        if (cancelled) return
        const current = casesRef.current
        if (current === null || gateStillRunning(current)) return
        clearInterval(timer)
      })
    }, GATE_POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [workflowId, version])

  // The case records' display facts, once (origin / captured when / problem).
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const reply = await api.getAutonomyHistory(workflowId)
      if (cancelled || reply === null) return
      const meta: Record<string, TestCaseRecord> = {}
      for (const record of reply.cases) meta[record.id] = record
      setCaseMeta(meta)
    })()
    return () => {
      cancelled = true
    }
  }, [workflowId])

  const retire = async (caseId: string): Promise<void> => {
    const reasonProblem = retireReasonError(retireReason)
    if (reasonProblem !== null) {
      setRetireError(reasonProblem)
      return
    }
    setRetireBusy(true)
    const reply = await api.retireTestCase(workflowId, caseId, retireReason.trim())
    setRetireBusy(false)
    if (reply === null) {
      setRetireError('The background did not answer — the case was not retired.')
      return
    }
    if (!reply.ok) {
      // A stale click: the case was retired elsewhere meanwhile. Honest
      // line, never an error surface — and the poll refreshes the list.
      setRetireError(RETIRE_STALE_LINE)
      return
    }
    setConfirmingCaseId(null)
    setRetireReason('')
    setRetireError(null)
    // The retired case leaves the gate list — one immediate poll.
    const gate = await api.getVersionGate(workflowId, version)
    if (gate !== null) {
      setCases(gate.cases)
      setCanApprove(gate.canApprove)
      onCanApprove?.(gate.canApprove)
    }
  }

  return (
    <section className="version-gate" aria-label="Saved test cases">
      <h2 className="section-title">Saved test cases</h2>
      <p className="muted version-gate-intro">
        Before you approve, this version is replayed read-only against every saved test case from failed or flagged runs.
      </p>

      {startedLine !== null && <p className="muted">{startedLine}</p>}
      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}

      {cases !== null && cases.length > 0 && (
        <ul className="version-gate-cases">
          {cases.map((entry) => {
            const meta = caseMeta[entry.caseId]
            const confirming = confirmingCaseId === entry.caseId
            return (
              <li key={entry.caseId} className="version-gate-case">
                <div className="version-gate-case-head">
                  <code>{entry.caseId}</code>
                  <span className={`chip gate-status--${entry.status}`}>{gateStatusLabel(entry.status)}</span>
                </div>
                {meta !== undefined && (
                  <p className="muted version-gate-case-meta">
                    {CASE_ORIGIN_LABELS[meta.origin]} · captured {formatRelativeTime(meta.createdAt, now)}
                    {meta.problem !== '' ? ` — ${meta.problem}` : ''}
                  </p>
                )}
                {entry.detail !== undefined && entry.status === 'fail' && (
                  <p className="version-gate-detail">{entry.detail}</p>
                )}
                {!confirming && (
                  <button
                    type="button"
                    className="btn btn--small btn--link version-gate-retire"
                    onClick={() => {
                      setRetireError(null)
                      setRetireReason('')
                      setConfirmingCaseId(entry.caseId)
                    }}
                    title="Retire this case on purpose — recorded with your reason, and the case stops blocking approval"
                  >
                    Retire this case
                  </button>
                )}
                {confirming && (
                  <div className="version-gate-retire-confirm">
                    <p className="muted">Retiring stops this case from blocking approval. The retirement and your reason are recorded.</p>
                    <input
                      className="field-input"
                      value={retireReason}
                      placeholder="Why? (required — recorded with the retirement)"
                      onChange={(event) => setRetireReason(event.target.value)}
                      disabled={retireBusy}
                    />
                    <span className="row-actions">
                      <button type="button" className="btn btn--small btn--hold" onClick={() => void retire(entry.caseId)} disabled={retireBusy}>
                        Retire case
                      </button>
                      <button type="button" className="btn btn--small" onClick={() => setConfirmingCaseId(null)} disabled={retireBusy}>
                        Keep
                      </button>
                    </span>
                    {retireError !== null && (
                      <p className="version-gate-retire-error" role="alert">
                        {retireError}
                      </p>
                    )}
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {cases !== null && cases.length === 0 && <p className="muted">No saved test cases for this workflow — nothing blocks this approval.</p>}

      {cases === null && error === null && (
        <p className="muted">{GATE_PENDING_LINE}</p>
      )}
      {cases !== null && !canApprove && <p className="muted version-gate-blocked">{GATE_APPROVAL_BLOCKED_LINE}</p>}
    </section>
  )
}
