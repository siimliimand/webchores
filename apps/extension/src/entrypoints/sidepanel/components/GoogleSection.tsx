/**
 * Settings: is Google connected, and disconnecting (task 6.6 of add-condition-paths-tabs-and-google-files).
 * Google is connected only when the user asks. Disconnecting names the workflows that still add rows to a
 * Google file first; their next rows then wait on this computer. Renders nothing in a build without Google.
 */

import { useCallback, useEffect, useState } from 'react'
import { connect, disconnect, isConnected, workflowsUsingGoogle, type GooglePanelDeps, type GoogleUse } from '../../../google/panel'
import { CONNECT_EXPLAINER, disconnectLine } from '../google-logic'
import { googleEnabled, realGoogleDeps } from '../google-access'

export interface GoogleAccess {
  enabled(): boolean
  deps(): GooglePanelDeps
  uses(): Promise<GoogleUse[]>
}

export const realGoogleAccess: GoogleAccess = { enabled: googleEnabled, deps: realGoogleDeps, uses: workflowsUsingGoogle }

export function GoogleSection({ access = realGoogleAccess }: { access?: GoogleAccess }) {
  const [connected, setConnected] = useState<boolean | null>(null)
  const [uses, setUses] = useState<GoogleUse[]>([])
  const [confirming, setConfirming] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const enabled = access.enabled()

  const reload = useCallback(async (): Promise<void> => {
    setConnected(await isConnected(access.deps()))
    setUses(await access.uses().catch(() => []))
  }, [access])

  useEffect(() => {
    if (enabled) void reload()
  }, [enabled, reload])

  if (!enabled || connected === null) return null

  const onConnect = async (): Promise<void> => {
    setBusy(true)
    const outcome = await connect(access.deps())
    setNote(outcome.ok ? null : outcome.error)
    await reload()
    setBusy(false)
  }
  const onDisconnect = async (): Promise<void> => {
    setBusy(true)
    const outcome = await disconnect(access.deps())
    setConfirming(false)
    setNote(outcome.revoked ? 'Google is disconnected. Your files and the waiting rows stay.' : 'Google is disconnected on this computer, but Google could not be reached to withdraw the access. You can also remove it at myaccount.google.com/permissions.')
    await reload()
    setBusy(false)
  }

  return (
    <section className="menu-group" aria-label="Google" data-google-section>
      <h2 className="section-title">Google files</h2>
      <p data-google-state>{connected ? 'Google is connected.' : 'Google is not connected.'}</p>
      {!connected && <p className="muted">{CONNECT_EXPLAINER}</p>}
      {note !== null && (
        <p className="notice" role="status" data-google-note>
          {note}
        </p>
      )}
      {!connected && (
        <button type="button" className="btn" data-google-connect disabled={busy} onClick={() => void onConnect()}>
          Connect Google
        </button>
      )}
      {connected && !confirming && (
        <button type="button" className="btn" data-google-disconnect disabled={busy} onClick={() => (uses.length > 0 ? setConfirming(true) : void onDisconnect())}>
          Disconnect Google
        </button>
      )}
      {connected && confirming && (
        <div className="notice notice--warn" role="group" aria-label="Disconnect Google" data-google-confirm>
          <p>{disconnectLine(uses)}</p>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void onDisconnect()}>
              Disconnect anyway
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setConfirming(false)}>
              Keep it connected
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
