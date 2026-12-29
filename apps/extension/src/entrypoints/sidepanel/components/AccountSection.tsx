/**
 * The Account/Pairing section (task 8.3): the device's pairing state and
 * the delivery loop's last attempt, driven by the pure reducer in
 * account-logic.ts. Unpaired → a code input (XXXX-XXXX) + Pair button;
 * paired → the device id, "Last synced", the pending count and a
 * "Sync now" button. Every error renders inline and honest — 429/401 text
 * comes straight from the background's typed replies; nothing alerts.
 *
 * LOCAL-ONLY MODE (task 1.4 of add-store-thin-build, design decision 5):
 * pairing is offered, never required — the whole build works unpaired. The
 * unpaired state says so ("Optional: …") and carries an explicit
 * "Skip — keep this device local-only" action that persists the
 * `pairingDismissed` settings flag; the dismissed form collapses to a
 * subtle "Pairing options" expander so it stays discoverable without
 * nagging. An inline error (failed pair, revocation) always re-opens the
 * form — honest errors never hide behind the collapse (the pure decision
 * lives in account-logic.ts).
 *
 * THE BACKEND-ORIGIN GATE (task 9.12 deployment, decision 16's pairing user
 * path): the MV3 service worker may fetch the backend origin only once it
 * is GRANTED as an optional host permission (the manifest has zero
 * install-time host permissions), and `permissions.request` only works
 * inside a user gesture — so every click here that reaches the backend
 * (Pair, Sync now, Restore from backup) asks FIRST, in the click, before
 * any message reaches the background. A refused grant is shown honestly
 * inline and no request is sent; the background stays the validator of
 * last resort.
 */

import { browser } from '#imports'
import { useEffect, useReducer, useRef, useState } from 'react'
import type { DeliveryStatus, OperationResult, RestoreResultReply } from '../../../lib/protocol'
import { autoGrantOrRequest } from '../../../lib/e2eGrant'
import { loadSettings, updateSettings } from '../../../lib/stores'
import {
  ACCOUNT_DELETED_NOTICE,
  PAIRING_CODE_HINT,
  PAIRING_DISMISSED_HEADLINE,
  pairingNotes,
  PAIRING_REOPEN_LABEL,
  PAIRING_SKIP_LABEL,
  backendPermissionRefusedText,
  effectiveBackendOrigin,
  initialAccountState,
  isPairingFormCollapsed,
  reduceAccount,
  toAccountView,
} from '../account-logic'
import { PLAN_LINE_LABELS, planLineNeedsUpgradeLink, planPrompt, UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'

export interface AccountSectionProps {
  /** The store build, which has no AI: the unpaired notes do not mention it. */
  storeBuild?: boolean
  /** The polled delivery status (null while the background has not answered yet). */
  status: DeliveryStatus | null
  now: Date
  /**
   * add-billing (task 4.1): the cached plan + entitlements + Billing link
   * (null before the first storage read). The PAIRED branch renders the
   * plan line from it; the unpaired branch ignores it entirely (local-only
   * mode: no plan line, no prompts, no links).
   */
  planState?: PlanPanelState | null
  /** Sends `pair-device` (App → api.ts); resolves with the reply, null when it did not answer. */
  onPair: (code: string) => Promise<OperationResult | null>
  /** Sends `sync-now`; resolves with the reply, null when it did not answer. */
  onSync: () => Promise<OperationResult | null>
  /** Sends `restore-from-backup`; resolves with the reply, null when it did not answer (task 9.13). */
  onRestore: () => Promise<RestoreResultReply | null>
}

/** The click-gate's answer: a refusal always names the origin it was refused for. */
type BackendAccessOutcome = { ok: true } | { ok: false; origin: string }

export function AccountSection({ status, now, planState = null, onPair, onSync, onRestore, storeBuild = false }: AccountSectionProps) {
  const notes = pairingNotes(storeBuild)
  const [state, dispatch] = useReducer(reduceAccount, undefined, initialAccountState)
  const [code, setCode] = useState('')
  // The local-only dismissal (task 1.4 of add-store-thin-build): the
  // persisted preference (`settings.pairingDismissed`) decides whether the
  // unpaired form starts collapsed; `reopened` is this panel session's
  // expander click (local — not persisted; the flag clears when the user
  // pairs, and an inline error forces the form open regardless).
  const [dismissed, setDismissed] = useState(false)
  const [reopened, setReopened] = useState(false)

  // The persisted preference, read on mount (a second panel instance
  // re-reads on its own mount). A broken storage read never hides pairing —
  // the form simply shows.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const settings = await loadSettings()
        if (!cancelled) setDismissed(settings.pairingDismissed === true)
      } catch {
        // storage unreachable — keep the pairing form visible
      }
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // The poll's status is the backend's truth; the reducer decides how it
  // merges with the local optimistic state (an in-flight pair is never
  // downgraded by a stale poll).
  useEffect(() => {
    dispatch({ type: 'status', status })
  }, [status])

  // The backend-origin permission state (task 9.12, decision 16): the click
  // handlers below must reach `permissions.request` with ZERO async work in
  // front (a user gesture does not survive an await — the approve-click
  // rule, design.md decision 8), so the settings read and the
  // `permissions.contains` probe happen HERE, re-run on every status tick
  // like the poll itself; the handlers consult this ref synchronously.
  const backendAccess = useRef<{ origin: string | null; granted: boolean }>({ origin: null, granted: false })

  useEffect(() => {
    if (status === null) return // no background answer yet — nothing to gate
    let cancelled = false
    void (async () => {
      let origin: string | null = null
      try {
        origin = effectiveBackendOrigin(await loadSettings())
      } catch {
        origin = null // storage unreachable — the clicks proceed without the ask
      }
      let granted = false
      if (origin !== null && typeof browser.permissions?.contains === 'function') {
        try {
          granted = await browser.permissions.contains({ origins: [`${origin}/*`] })
        } catch {
          granted = false
        }
      }
      if (!cancelled) backendAccess.current = { origin, granted }
    })()
    return () => {
      cancelled = true
    }
  }, [status])

  const view = toAccountView(state, now)

  /**
   * The ONE-TIME account-deleted notice (add-account-data-rights): the first
   * render of the pinned message persists `accountDeletedNoticeSeen: true`
   * through the same direct-settings seam the pairing-dismiss preference
   * uses — later 2 s polls, panel re-opens and reducer runs see the flag and
   * never re-show it. The ref keeps this a single write per panel session;
   * a storage failure is logged, not fatal (the notice would simply show
   * again on the next mount).
   */
  const noticePersisted = useRef(false)
  useEffect(() => {
    if (view.phase !== 'unpaired' || view.error !== ACCOUNT_DELETED_NOTICE || noticePersisted.current) return
    noticePersisted.current = true
    void updateSettings({ accountDeletedNoticeSeen: true }).catch((error: unknown) => {
      console.warn('[bwa/panel] persisting accountDeletedNoticeSeen failed', error)
    })
  }, [view.phase, view.error])

  /**
   * The click-time half of the backend-origin gate: called synchronously
   * inside the gesture, it either resolves `{ ok: true }` immediately
   * (nothing to ask: no derivable origin, already granted — the prompt is
   * skipped silently — or the permissions API is unavailable in a
   * non-extension runtime, like the approve click's graceful skip) or calls
   * `permissions.request` as the handler's first async-capable statement.
   * The e2e auto-grant seam (lib/e2eGrant.ts) resolves the request under
   * the E2E_AUTO_GRANT build.
   */
  const ensureBackendAccess = (): Promise<BackendAccessOutcome> => {
    const origin = backendAccess.current.origin
    if (origin === null || backendAccess.current.granted || typeof browser.permissions?.request !== 'function') {
      return Promise.resolve({ ok: true })
    }
    return autoGrantOrRequest(
      { origins: [`${origin}/*`], permissions: [] },
      (request) => browser.permissions.request(request as Parameters<typeof browser.permissions.request>[0]),
    ).then(
      (granted) => (granted ? { ok: true as const } : { ok: false as const, origin }),
      (error: unknown) => {
        // The prompt failed/crashed — honest refusal, not a silent fallthrough.
        console.warn('[bwa/panel] permissions.request failed', error)
        return { ok: false as const, origin }
      },
    )
  }

  const handlePair = (): void => {
    dispatch({ type: 'pair-submitted', code })
    const requested = code.trim().toUpperCase()
    if (requested === '') return // the reducer already showed the format hint — no prompt, no message
    void ensureBackendAccess().then((access) => {
      if (!access.ok) {
        // Refused in the click: no pair-device message is sent at all.
        dispatch({ type: 'pair-failed', message: backendPermissionRefusedText(access.origin, 'pairing') })
        return
      }
      void (async () => {
        const reply = await onPair(requested)
        if (reply === null) {
          dispatch({ type: 'pair-failed', message: 'The background did not answer — the device was not paired.' })
        } else if (reply.ok) {
          dispatch({ type: 'pair-succeeded' })
          setCode('')
        } else {
          dispatch({ type: 'pair-failed', message: reply.error ?? 'Pairing failed — try again.' })
        }
      })()
    })
  }

  const handleSync = (): void => {
    dispatch({ type: 'sync-started' })
    void ensureBackendAccess().then((access) => {
      if (!access.ok) {
        dispatch({ type: 'sync-finished', ok: false, error: backendPermissionRefusedText(access.origin, 'sync') })
        return
      }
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
    })
  }

  const handleRestore = (): void => {
    dispatch({ type: 'restore-started' })
    void ensureBackendAccess().then((access) => {
      if (!access.ok) {
        dispatch({ type: 'restore-finished', ok: false, error: backendPermissionRefusedText(access.origin, 'restore') })
        return
      }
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
    })
  }

  /**
   * The skip action (task 1.4): persist the preference and collapse the
   * form to the expander. Storage failure is logged, not fatal — the local
   * state already collapsed, and the next panel mount re-reads whatever
   * persisted.
   */
  const handleDismissPairing = (): void => {
    setDismissed(true)
    setReopened(false)
    void updateSettings({ pairingDismissed: true }).catch((error: unknown) => {
      console.warn('[bwa/panel] persisting pairingDismissed failed', error)
    })
  }

  /** The expander click: re-open the form and clear the persisted preference. */
  const handleReopenPairing = (): void => {
    setReopened(true)
    setDismissed(false)
    void updateSettings({ pairingDismissed: undefined }).catch((error: unknown) => {
      console.warn('[bwa/panel] clearing pairingDismissed failed', error)
    })
  }

  return (
    <section className="section" aria-label="Account">
      <div className="card account-card">
        {view.phase === 'paired' ? (
          <>
            <strong>Paired{view.deviceId !== null ? ` — device ${view.deviceId}` : ''}</strong>
            {/* add-billing (task 4.1): the plan line — paired devices only.
                'free' carries the upgrade link (the Billing page at
                `<web origin>/billing`); solo/pilot show plain. An unresolvable
                origin renders the label without a link — never a broken one. */}
            {planState !== null && (
              <p className="muted account-meta" data-plan-line={planState.plan}>
                {PLAN_LINE_LABELS[planState.plan]}
                {planLineNeedsUpgradeLink(planState.plan) && planState.billingUrl !== null && (
                  <>
                    {' — '}
                    <a href={planState.billingUrl} target="_blank" rel="noreferrer">
                      {UPGRADE_LINK_LABEL}
                    </a>
                  </>
                )}
              </p>
            )}
            {/* add-billing (task 4.2, backup at its choice point): pairing is
                what opts a device into account backup — the prompt lives
                next to the sync/restore actions while the cached
                entitlements say the plan lacks backup. Nothing here is
                blocked: runs, scheduling and the panel all keep working. */}
            {planPrompt(planState, 'backup') !== null && (
              <p className="notice notice--warn" role="note" data-plan-prompt="backup">
                {planPrompt(planState, 'backup')?.text}
                {planPrompt(planState, 'backup')?.url !== null && (
                  <>
                    {' '}
                    <a href={planPrompt(planState, 'backup')?.url ?? undefined} target="_blank" rel="noreferrer">
                      {UPGRADE_LINK_LABEL}
                    </a>
                  </>
                )}
              </p>
            )}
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
        ) : isPairingFormCollapsed({ dismissed, reopened, error: view.error }) ? (
          <>
            <strong>{PAIRING_DISMISSED_HEADLINE}</strong>
            <p className="muted account-meta">{notes.dismissed}</p>
            <span className="account-actions">
              <button type="button" className="btn btn--link" onClick={handleReopenPairing}>
                {PAIRING_REOPEN_LABEL}
              </button>
            </span>
          </>
        ) : (
          <>
            <strong>Pair this device</strong>
            <p className="muted account-meta">
              {notes.optional} Enter the one-time code from the web app ({PAIRING_CODE_HINT}) so run results and
              notices reach your account.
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
            <span className="account-actions">
              <button type="button" className="btn btn--link" onClick={handleDismissPairing}>
                {PAIRING_SKIP_LABEL}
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
