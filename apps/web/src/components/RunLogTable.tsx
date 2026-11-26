/**
 * The run-detail step log table (seq, step, type, status, duration, matched
 * locator, checks with expected values, error). Content-free by design —
 * the columns render exactly the metadata the backend stores (privacy
 * spec); checks summarising lives in lib/api.ts's parseChecks output.
 */

import type { StepCheck, StepLog } from '../lib/api'
import { formatDuration, parseInstantMs } from '../lib/time'

function ChecksCell({ checks }: { checks: StepCheck[] }) {
  if (checks.length === 0) return <>—</>
  const passed = checks.filter((check) => check.passed).length
  return (
    <ul className="checks">
      {checks.map((check, index) => (
        <li key={index} className={check.passed ? 'check check--pass' : 'check check--fail'}>
          {check.passed ? '✓' : '✗'} {check.name}
          {check.expected !== undefined && <span className="muted"> (expected: {check.expected})</span>}
        </li>
      ))}
      <li className="muted">
        {passed}/{checks.length} passed
      </li>
    </ul>
  )
}

export function RunLogTable({ logs }: { logs: StepLog[] }) {
  if (logs.length === 0) {
    return <p className="muted">No step logs (they may have expired after 30 days — the run row stays).</p>
  }
  return (
    <table className="table">
      <thead>
        <tr>
          <th>#</th>
          <th>Step</th>
          <th>Type</th>
          <th>Status</th>
          <th>Duration</th>
          <th>Matched locator</th>
          <th>Checks</th>
          <th>Error</th>
        </tr>
      </thead>
      <tbody>
        {logs.map((log) => (
          <tr key={log.seq}>
            <td>{log.seq}</td>
            <td>{log.stepId}</td>
            <td>{log.type}</td>
            <td>{log.status}</td>
            <td>{formatDuration(parseInstantMs(log.startedAt), log.finishedAt === null ? null : parseInstantMs(log.finishedAt)) ?? '—'}</td>
            <td>{log.locatorMatched === null ? '—' : <code>{log.locatorMatched}</code>}</td>
            <td>
              <ChecksCell checks={log.checks} />
            </td>
            <td>{log.error === null ? '—' : <span className="error-text">{log.error}</span>}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
