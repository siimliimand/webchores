/**
 * Dashboard (thin renderer): the workflow table (GET /api/v1/workflows —
 * name, active version, autonomy-level chip, last-run status chip + relative
 * finish time, link to the run history) plus a one-line devices summary.
 * Two fetches in parallel; each fails honestly on its own.
 */

import { useEffect, useState } from 'react'
import { api, isAuthError, type DeviceSummary, type WorkflowSummary } from '../lib/api'
import { href } from '../lib/router'
import { relativeTime } from '../lib/time'
import { Link, useNavigate } from '../nav'
import { AutonomyChip, RunStatusChip } from '../components/StatusChip'

export function DashboardPage() {
  const navigate = useNavigate()
  const [workflows, setWorkflows] = useState<WorkflowSummary[] | null>(null)
  const [workflowError, setWorkflowError] = useState<string | null>(null)
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null)
  const [deviceError, setDeviceError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const result = await api.listWorkflows()
        if (!cancelled) setWorkflows(result)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        if (!cancelled) setWorkflowError(cause instanceof Error ? cause.message : 'The workflow list could not be loaded.')
      }
    })()
    void (async () => {
      try {
        const result = await api.listDevices()
        if (!cancelled) setDevices(result)
      } catch (cause) {
        if (!cancelled && !isAuthError(cause)) setDeviceError(cause instanceof Error ? cause.message : 'The device list could not be loaded.')
      }
    })()
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [navigate])

  const activeCount = devices?.filter((device) => device.status === 'active').length ?? 0

  return (
    <main className="page page--wide">
      <h1>Dashboard</h1>
      <p className="muted">
        {devices === null
          ? deviceError !== null
            ? `Devices: could not load — ${deviceError}`
            : 'Devices: loading…'
          : `${devices.length} ${devices.length === 1 ? 'device' : 'devices'} · ${activeCount} active · see the devices page for details`}
      </p>

      <h2>Workflows</h2>
      {workflowError !== null && (
        <p className="notice notice--error" role="status">
          {workflowError}
        </p>
      )}
      {workflows === null && workflowError === null && <p className="muted">Loading workflows…</p>}
      {workflows !== null && workflows.length === 0 && (
        <p className="muted">No workflows yet — they appear here once a paired device has run or backed up one.</p>
      )}
      {workflows !== null && workflows.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Active version</th>
              <th>Autonomy</th>
              <th>Last run</th>
              <th>Finished</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {workflows.map((workflow) => (
              <tr key={workflow.id}>
                <td>{workflow.name}</td>
                <td>{workflow.activeVersion === null ? '—' : `v${workflow.activeVersion}`}</td>
                <td>{workflow.autonomy === null ? '—' : <AutonomyChip level={workflow.autonomy.level} />}</td>
                <td>{workflow.lastRun === null ? 'Never run' : <RunStatusChip status={workflow.lastRun.status} />}</td>
                <td>{workflow.lastRun === null ? '—' : relativeTime(workflow.lastRun.finishedAt ?? workflow.lastRun.startedAt, nowMs)}</td>
                <td>
                  <Link to={href.workflowRuns(workflow.id)}>Run history</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  )
}
