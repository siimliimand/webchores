/**
 * Run history for one workflow (thin renderer): GET
 * /api/v1/workflows/:id/runs with keyset pagination — the "Load older"
 * button sends the oldest loaded `startedAt` as `before`, the state machine
 * in lib/runsPage.ts decides cursor + hasMore. Each row links to the run
 * detail and carries the flag action (add-ratings-and-autonomy). Unknown
 * id / someone else's workflow = the backend's 404, said plainly.
 *
 * The History tab (harden-for-public-launch task 1.2): the server-side
 * change audit for the same workflow — versions backed up/restored,
 * device-reported approvals, schedule moves, deletions — with the
 * "as reported by your devices" framing. Tab state is local; Runs stays
 * the default.
 */

import { useEffect, useState, type FormEvent, type MouseEvent } from 'react'
import { api, ApiError, isAuthError, type RunWithLogs, type WorkflowAuditEntry } from '../lib/api'
import { auditLine, historyFraming } from '../lib/auditHistory'
import { href, type Route } from '../lib/router'
import { initialRunsPage, pageLoaded } from '../lib/runsPage'
import { formatDuration, formatInstant, parseInstantMs, relativeTime } from '../lib/time'
import { Link, useNavigate } from '../nav'
import { RunStatusChip } from '../components/StatusChip'

const PAGE_LIMIT = 20

export function WorkflowRunsPage({ route }: { route: Extract<Route, { kind: 'workflow-runs' }> }) {
  const navigate = useNavigate()
  const [tab, setTab] = useState<'runs' | 'history'>('runs')
  const [page, setPage] = useState(initialRunsPage)
  const [audit, setAudit] = useState<WorkflowAuditEntry[] | null>(null)
  const [auditError, setAuditError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const fetchOlder = (): void => {
    setError(null)
    setLoading(true)
    void (async () => {
      try {
        const runs = await api.listWorkflowRuns(route.workflowId, {
          limit: PAGE_LIMIT,
          ...(page.cursor !== null ? { before: page.cursor } : {}),
        })
        setPage((current) => pageLoaded(current, runs, PAGE_LIMIT))
        setNowMs(Date.now())
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        if (cause instanceof Error && 'status' in cause && (cause as { status?: number }).status === 404) setNotFound(true)
        else setError(cause instanceof Error ? cause.message : 'The run history could not be loaded.')
      } finally {
        setLoading(false)
      }
    })()
  }

  const fetchAudit = (): void => {
    setAuditError(null)
    void (async () => {
      try {
        setAudit(await api.getWorkflowAudit(route.workflowId))
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        if (cause instanceof Error && 'status' in cause && (cause as { status?: number }).status === 404) setNotFound(true)
        else setAuditError(cause instanceof Error ? cause.message : 'The change history could not be loaded.')
      }
    })()
  }

  useEffect(() => {
    // Route change (App re-keys nothing, so reset explicitly) then fetch.
    setPage(initialRunsPage())
    setTab('runs')
    setAudit(null)
    setAuditError(null)
    setNotFound(false)
    fetchOlder()
  }, [route.workflowId])

  const switchTab = (next: 'runs' | 'history'): void => {
    if (next === tab) return
    setTab(next)
    if (next === 'history' && audit === null && auditError === null) fetchAudit()
  }

  const onLoadOlder = (event: MouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    if (!loading && page.hasMore) fetchOlder()
  }

  if (notFound) {
    return (
      <main className="page page--wide">
        <h1>Run history</h1>
        <p className="notice notice--fallback">This workflow does not exist (or is not on your account).</p>
        <p className="muted">
          <Link to={href.dashboard}>Back to the dashboard</Link>
        </p>
      </main>
    )
  }

  return (
    <main className="page page--wide">
      <h1>Run history</h1>
      <p className="muted">
        Newest first. <Link to={href.dashboard}>All workflows</Link>
      </p>
      <div className="tabs" role="tablist" aria-label="Workflow history views">
        <button type="button" role="tab" aria-selected={tab === 'runs'} className={tab === 'runs' ? 'tab tab--active' : 'tab'} onClick={() => switchTab('runs')}>
          Runs
        </button>
        <button type="button" role="tab" aria-selected={tab === 'history'} className={tab === 'history' ? 'tab tab--active' : 'tab'} onClick={() => switchTab('history')}>
          History
        </button>
      </div>
      {tab === 'runs' ? (
        <RunsTab page={page} loading={loading} error={error} nowMs={nowMs} onLoadOlder={onLoadOlder} />
      ) : (
        <HistoryTab audit={audit} error={auditError} />
      )}
    </main>
  )
}

function RunsTab({
  page,
  loading,
  error,
  nowMs,
  onLoadOlder,
}: {
  page: ReturnType<typeof initialRunsPage>
  loading: boolean
  error: string | null
  nowMs: number
  onLoadOlder: (event: MouseEvent<HTMLButtonElement>) => void
}) {
  return (
    <section aria-label="Runs">
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      {page.runs.length === 0 && !loading && !page.hasMore && <p className="muted">No runs yet.</p>}
      {page.runs.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Status</th>
              <th>Trigger</th>
              <th>Started</th>
              <th>Duration</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {page.runs.map((run) => (
              <RunRow key={run.id} run={run} nowMs={nowMs} />
            ))}
          </tbody>
        </table>
      )}
      {loading && <p className="muted">Loading runs…</p>}
      {!loading && page.hasMore && (
        <p>
          <button type="button" className="button" onClick={onLoadOlder}>
            Load older runs
          </button>
        </p>
      )}
    </section>
  )
}

function HistoryTab({ audit, error }: { audit: WorkflowAuditEntry[] | null; error: string | null }) {
  if (error !== null) {
    return (
      <section aria-label="Change history">
        <p className="notice notice--error" role="status">
          {error}
        </p>
      </section>
    )
  }
  if (audit === null) {
    return (
      <section aria-label="Change history">
        <p className="muted">Loading history…</p>
      </section>
    )
  }
  return (
    <section aria-label="Change history">
      <p className="muted">{historyFraming(audit)}</p>
      {audit.length === 0 ? (
        <p className="muted">No changes recorded yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Change</th>
              <th>By</th>
              <th>When</th>
            </tr>
          </thead>
          <tbody>
            {audit.map((entry) => {
              const line = auditLine(entry)
              // Unknown event kinds render as the raw event name — never a
              // guessed sentence (auditLine answers null only for kinds this
              // build does not know).
              return (
                <tr key={entry.id}>
                  <td>
                    {line ?? entry.event}
                    {entry.version !== null && <span className="muted"> (version {entry.version})</span>}
                  </td>
                  <td>{entry.actorName}</td>
                  <td>
                    {formatInstant(entry.at) ?? entry.at} <span className="muted">({relativeTime(entry.at, Date.now())})</span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
    </section>
  )
}

function RunRow({ run, nowMs }: { run: RunWithLogs; nowMs: number }) {
  const duration = formatDuration(parseInstantMs(run.startedAt), run.finishedAt === null ? null : parseInstantMs(run.finishedAt))
  // Awaiting-device rows are projections of expected runs — no run page
  // exists yet (their id is `awaiting:<expectedRunId>`, not a run uuid),
  // so no Details link and no Flag action either.
  const awaiting = run.status === 'awaiting-device'
  return (
    <tr>
      <td>
        <RunStatusChip status={run.status} />
        {run.supersededBy !== null && (
          <span className="muted"> superseded by {formatInstant(run.supersededBy.dueTimeIso) ?? run.supersededBy.dueTimeIso}</span>
        )}
      </td>
      <td>{run.triggerKind}</td>
      <td>
        {formatInstant(run.startedAt) ?? run.startedAt} <span className="muted">({relativeTime(run.startedAt, nowMs)})</span>
      </td>
      <td>{awaiting ? '—' : (duration ?? '—')}</td>
      <td>
        {awaiting ? (
          <span className="muted">waiting for the device</span>
        ) : (
          <div className="row row--items">
            <Link to={href.runDetail(run.id)}>Details</Link>
            <FlagAction runId={run.id} />
          </div>
        )}
      </td>
    </tr>
  )
}

/**
 * The per-row flag action (add-ratings-and-autonomy): POST
 * /api/v1/runs/:id/flag behind a two-step inline confirm (Settings'
 * "Your data" idiom) with an optional reason. The backend does not expose
 * flag status on runs, so the cell starts as a plain action and reports
 * only what this session's own call did: 201 → flagged, 409 → already
 * flagged, everything else surfaces like the page's other API errors.
 */
function FlagAction({ runId }: { runId: string }) {
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [reason, setReason] = useState('')
  const [flagged, setFlagged] = useState(false)
  const [alreadyFlagged, setAlreadyFlagged] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setError(null)
    setBusy(true)
    const trimmed = reason.trim()
    void (async () => {
      try {
        await api.flagRun(runId, trimmed === '' ? undefined : { reason: trimmed })
        setFlagged(true)
        setConfirming(false)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        if (cause instanceof ApiError && cause.status === 409) {
          setAlreadyFlagged(true)
          setConfirming(false)
        } else {
          setError(cause instanceof Error ? cause.message : 'The run could not be flagged.')
        }
      } finally {
        setBusy(false)
      }
    })()
  }

  if (flagged) {
    return (
      <div className="flag-outcome">
        <p className="notice notice--ok" role="status">
          Run flagged.
        </p>
        <p className="muted">Reaches your device at its next contact.</p>
      </div>
    )
  }

  if (!confirming) {
    return (
      <div className="flag-outcome">
        <button
          type="button"
          className="button button--ghost"
          onClick={() => {
            setAlreadyFlagged(false)
            setError(null)
            setConfirming(true)
          }}
        >
          Flag
        </button>
        {alreadyFlagged && <p className="muted">Already flagged.</p>}
        {error !== null && <p className="error-text">{error}</p>}
      </div>
    )
  }

  return (
    <form onSubmit={submit} className="stack flag-form">
      <p className="muted">Flag this run? A flag can only lower the workflow's autonomy.</p>
      <label>
        Reason (optional)
        <input
          type="text"
          autoComplete="off"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
      </label>
      <div className="row">
        <button type="submit" className="button button--danger" disabled={busy}>
          {busy ? 'Flagging…' : 'Flag run'}
        </button>
        <button
          type="button"
          className="button button--ghost"
          disabled={busy}
          onClick={() => {
            setConfirming(false)
            setError(null)
          }}
        >
          Cancel
        </button>
      </div>
      {error !== null && <p className="error-text">{error}</p>}
    </form>
  )
}
