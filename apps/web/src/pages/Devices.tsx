/**
 * Devices page (thin renderer): the account's paired devices (GET
 * /api/v1/devices) with name, created, last-seen, status, and a confirmed
 * Remove (DELETE /api/v1/devices/:id — unpair + schedule withdrawal on the
 * backend). All loading/error/empty states say exactly what happened.
 */

import { useCallback, useEffect, useState } from 'react'
import { api, isAuthError, type DeviceSummary } from '../lib/api'
import { deviceStatusView } from '../lib/statusChip'
import { formatInstant, relativeTime } from '../lib/time'
import { useNavigate } from '../nav'
import { href } from '../lib/router'
import { StatusChip } from '../components/StatusChip'

export function DevicesPage() {
  const navigate = useNavigate()
  const [devices, setDevices] = useState<DeviceSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const load = useCallback((): void => {
    setError(null)
    void (async () => {
      try {
        setDevices(await api.listDevices())
        setNowMs(Date.now())
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The device list could not be loaded.')
      }
    })()
  }, [navigate])

  useEffect(() => {
    load()
  }, [load])

  const remove = (device: DeviceSummary): void => {
    if (removingId !== null) return
    if (!window.confirm(`Remove “${device.name}” (${device.id})? Its token stops working and its schedules are withdrawn.`)) return
    setRemovingId(device.id)
    setError(null)
    void (async () => {
      try {
        await api.removeDevice(device.id)
        load()
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : 'The device could not be removed.')
      } finally {
        setRemovingId(null)
      }
    })()
  }

  return (
    <main className="page page--wide">
      <h1>Devices</h1>
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      {devices === null && error === null && <p className="muted">Loading devices…</p>}
      {devices !== null && devices.length === 0 && (
        <p className="muted">
          No devices yet — pair one from the <a href={href.pairing}>pairing page</a>.
        </p>
      )}
      {devices !== null && devices.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Id</th>
              <th>Created</th>
              <th>Last seen</th>
              <th>Status</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {devices.map((device) => (
              <tr key={device.id}>
                <td>{device.name}</td>
                <td>
                  <code>{device.id}</code>
                </td>
                <td>{formatInstant(device.createdAt) ?? device.createdAt}</td>
                <td>{relativeTime(device.lastSeenAt, nowMs)}</td>
                <td>
                  <StatusChip view={deviceStatusView(device.status)} />
                </td>
                <td>
                  {device.status === 'active' && (
                    <button type="button" className="button button--danger" onClick={() => remove(device)} disabled={removingId !== null}>
                      {removingId === device.id ? 'Removing…' : 'Remove'}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </main>
  )
}
