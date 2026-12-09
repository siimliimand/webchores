/**
 * Run detail (thin renderer): GET /api/v1/runs/:id — the summary line
 * (status chip, trigger, times, scheduled due time when present, ids) and
 * the step log table. The table's decisions live in
 * components/RunLogTable.tsx + lib/api.ts; this page only places them.
 */

import { useEffect, useState } from 'react'
import { api, isAuthError, type RunWithLogs } from '../lib/api'
import { href, type Route } from '../lib/router'
import { formatDuration, formatInstant, parseInstantMs, relativeTime } from '../lib/time'
import { Link, useNavigate } from '../nav'
import { RunStatusChip } from '../components/StatusChip'
import { RunLogTable } from '../components/RunLogTable'

export function RunDetailPage({ route }: { route: Extract<Route, { kind: 'run-detail' }> }) {
  const navigate = useNavigate()
  const [run, setRun] = useState<RunWithLogs | null>(null)
  const [notFound, setNotFound] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false
    setError(null)
    setNotFound(false)
    setRun(null)
    void (async () => {
      try {
        const loaded = await api.getRun(route.runId)
        if (!cancelled) setRun(loaded)
      } catch (cause) {
        if (cancelled) return
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        if (cause instanceof Error && 'status' in cause && (cause as { status?: number }).status === 404) setNotFound(true)
        else setError(cause instanceof Error ? cause.message : 'The run could not be loaded.')
      }
    })()
    return () => {
      cancelled = true
    }
  }, [route.runId, navigate])

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  if (notFound) {
    return (
      <main className="page page--wide">
        <h1>Run</h1>
        <p className="notice notice--fallback">This run does not exist (or is not on your account).</p>
        <p className="muted">
          <Link to={href.dashboard}>Back to the dashboard</Link>
        </p>
      </main>
    )
  }

  const duration = run === null ? null : formatDuration(parseInstantMs(run.startedAt), run.finishedAt === null ? null : parseInstantMs(run.finishedAt))

  return (
    <main className="page page--wide">
      <h1>Run</h1>
      <p className="muted">
        <Link to={href.dashboard}>All workflows</Link>
      </p>
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      {run === null && error === null && <p className="muted">Loading run…</p>}
      {run !== null && (
        <>
          <dl className="run-summary">
            <dt>Status</dt>
            <dd>
              <RunStatusChip status={run.status} />
            </dd>
            {run.supersededBy !== null && (
              <>
                <dt>Superseded by</dt>
                <dd>
                  <code>{run.supersededBy.id}</code>{' '}
                  <span className="muted">due {formatInstant(run.supersededBy.dueTimeIso) ?? run.supersededBy.dueTimeIso}</span>
                </dd>
              </>
            )}
            <dt>Trigger</dt>
            <dd>{run.triggerKind}</dd>
            {run.scheduledDueTime !== null && (
              <>
                <dt>Scheduled due</dt>
                <dd>
                  {formatInstant(run.scheduledDueTime) ?? run.scheduledDueTime}{' '}
                  <span className="muted">({relativeTime(run.scheduledDueTime, nowMs)})</span>
                </dd>
              </>
            )}
            <dt>Started</dt>
            <dd>{formatInstant(run.startedAt) ?? run.startedAt}</dd>
            <dt>Finished</dt>
            <dd>
              {run.finishedAt === null ? '—' : `${formatInstant(run.finishedAt) ?? run.finishedAt} (${relativeTime(run.finishedAt, nowMs)})`}
            </dd>
            <dt>Duration</dt>
            <dd>{duration ?? '—'}</dd>
            <dt>Run id</dt>
            <dd>
              <code>{run.id}</code>
            </dd>
            <dt>Device id</dt>
            <dd>
              <code>{run.deviceId}</code>
            </dd>
            <dt>Client run id</dt>
            <dd>
              <code>{run.clientRunId}</code>
            </dd>
          </dl>
          <h2>Step log</h2>
          <RunLogTable logs={run.logs} />
        </>
      )}
    </main>
  )
}
