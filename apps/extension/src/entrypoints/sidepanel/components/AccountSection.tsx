/**
 * The Account/Pairing section (task 8.3): the device's pairing state and
 * the delivery loop's last attempt, driven by the pure reducer in
 * account-logic.ts. Unpaired → a code input (XXXX-XXXX) + Pair button;
 * paired → the device id, "Last synced", the pending count and a
 * "Sync now" button. Every error renders inline and honest — 429/401 text
 * comes straight from the background's typed replies; nothing alerts.
 */

import { useEffect, useReducer, useState } from 'react'
import type { DeliveryStatus, OperationResult, RestoreResultReply } from '../../../lib/protocol'
import { PAIRING_CODE_HINT, initialAccountState, reduceAccount, toAccountView } from '../account-logic'

export interface AccountSectionProps {
  /** The polled delivery status (null while the background has not answered yet). */
  status: DeliveryStatus | null
  now: Date
  /** Sends `pair-device` (App → api.ts); resolves with the reply, null when it did not answer. */
  onPair: (code: string) => Promise<OperationResult | null>
  /** Sends `sync-now`; resolves with the reply, null when it did not answer. */
  onSync: () => Promise<OperationResult | null>
  /** Sends `restore-from-backup`; resolves with the reply, null when it did not answer (task 9.13). */
  onRestore: () => Promise<RestoreResultReply | null>
}

export function AccountSection({ status, now, onPair, onSync, onRestore }: AccountSectionProps) {
  const [state, dispatch] = useReducer(reduceAccount, undefined, initialAccountState)
  const [code, setCode] = useState('')

  // The poll's status is the backend's truth; the reducer decides how it
  // merges with the local optimistic state (an in-flight pair is never
  // downgraded by a stale poll).
  useEffect(() => {
    dispatch({ type: 'status', status })
  }, [status])

  const view = toAccountView(state, now)

  const handlePair = (): void => {
    dispatch({ type: 'pair-submitted', code })
    void (async () => {
      const reply = await onPair(code.trim().toUpperCase())
      if (reply === null) {
        dispatch({ type: 'pair-failed', message: 'The background did not answer — the device was not paired.' })
      } else if (reply.ok) {
        dispatch({ type: 'pair-succeeded' })
        setCode('')
      } else {
        dispatch({ type: 'pair-failed', message: reply.error ?? 'Pairing failed — try again.' })
      }
    })()
  }

  const handleSync = (): void => {
    dispatch({ type: 'sync-started' })
    void (async () => {
      const reply = await onSync()
      if (reply === null) {
        dispatch({ type: 'sync-finished', ok: false, error: 'The background did not answer — nothing was synced.' })
      } else if (reply.ok) {
        dispatch({ type: 'sync-finished', ok: true })
      } else {
        dispatch({ type: 'sync-finished', ok: false, error: reply.error ?? 'The sync failed — entries stay queued.' })
      }
    })()
  }

  const handleRestore = (): void => {
    dispatch({ type: 'restore-started' })
    void (async () => {
      const reply = await onRestore()
      if (reply === null) {
        dispatch({ type: 'restore-finished', ok: false, error: 'The background did not answer — nothing was restored.' })
      } else if (reply.ok) {
        dispatch({ type: 'restore-finished', ok: true, summary: reply.messages?.[0] ?? 'Restore finished.' })
      } else {
        dispatch({ type: 'restore-finished', ok: false, error: reply.error ?? 'The restore failed — try again.' })
      }
    })()
  }

  return (
    <section className="section" aria-label="Account">
      <h2 className="section-title">Account</h2>
      <div className="card account-card">
        {view.phase === 'paired' ? (
          <>
            <strong>Paired{view.deviceId !== null ? ` — device ${view.deviceId}` : ''}</strong>
            <p className="muted account-meta">
              {view.lastSyncLabel === null ? 'Never synced.' : `Last synced ${view.lastSyncLabel}.`}
              {view.pendingLabel !== null ? ` ${view.pendingLabel}.` : ''}
            </p>
            <span className="account-actions">
              <button type="button" className="btn btn--small" disabled={view.syncing || view.restoring} onClick={handleSync} title="Send every queued run result to the backend now">
                {view.syncing ? 'Syncing…' : 'Sync now'}
              </button>
              <button
                type="button"
                className="btn btn--small"
                disabled={view.restoring || view.syncing}
                onClick={handleRestore}
                title="Import every backed-up workflow from your account as unapproved drafts"
              >
                {view.restoring ? 'Restoring…' : 'Restore from backup'}
              </button>
            </span>
            {view.restoreSummary !== null && (
              <p className="muted account-meta" role="status">
                {view.restoreSummary}
              </p>
            )}
            {view.schedulesSyncError !== null && (
              <p className="account-feedback account-feedback--error" role="alert">
                Schedule sync failed: {view.schedulesSyncError}
              </p>
            )}
            {view.backupSyncError !== null && (
              <p className="account-feedback account-feedback--error" role="alert">
                Backup sync failed: {view.backupSyncError}
              </p>
            )}
          </>
        ) : (
          <>
            <strong>Pair this device</strong>
            <p className="muted account-meta">
              Enter the one-time code from the web app ({PAIRING_CODE_HINT}) so run results and notices reach your account.
            </p>
            <span className="account-actions">
              <input
                type="text"
                className="account-code"
                aria-label="Pairing code"
                placeholder={PAIRING_CODE_HINT}
                value={code}
                disabled={view.inputDisabled}
                onChange={(event) => setCode(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !view.inputDisabled) handlePair()
                }}
              />
              <button type="button" className="btn btn--small btn--primary" disabled={view.pairing} onClick={handlePair}>
                {view.pairing ? 'Pairing…' : 'Pair'}
              </button>
            </span>
          </>
        )}
        {view.error !== null && (
          <p className="account-feedback account-feedback--error" role="alert">
            {view.error}
          </p>
        )}
      </div>
    </section>
  )
}
