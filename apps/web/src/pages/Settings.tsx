/**
 * Settings page (thin renderer): the account's offline-alert threshold
 * (design decision 4 of add-offline-aware-scheduling). Shows the current
 * value from GET /api/v1/settings (the default when nothing was saved yet),
 * saves via PUT, and says exactly what happened inline — same notice style
 * as the other pages. The "Your data" section (add-account-data-rights) adds
 * the account export, run-history deletion and account deletion; re-auth
 * failures (403) show inline — only a real 401 sends the user to sign-in.
 * The "Connected chat apps" section (add-chat-connector task 3.1) lists the
 * account's live connector grants with a confirmed revoke.
 */

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { api, ApiError, isAuthError, type AccountSettings, type ConnectorAppSummary } from '../lib/api'
import { authClient } from '../lib/authClient'
import { userTwoFactorEnabled } from '../lib/totp'
import { isDeletePhraseConfirmed, totpRequired, triggerDownload } from '../lib/dataRights'
import {
  CONNECTED_APPS_EMPTY,
  REVOKE_ALREADY_GONE_NOTICE,
  connectorAppDisplayName,
  connectorAppLastUsedLabel,
  connectorAppRegisteredLine,
  isRevokeNotFound,
  revokeConnectorAppConfirmMessage,
  revokeConnectorAppDoneMessage,
} from '../lib/connectorConsent'
import { formatInstant } from '../lib/time'
import { useNavigate, Link } from '../nav'
import { href } from '../lib/router'

const MIN_DAYS = 1
const MAX_DAYS = 14

/** Plain-language plan labels for the settings plan line (add-billing 3.1). */
const PLAN_LABEL: Record<AccountSettings['plan'], string> = {
  free: 'Free',
  solo: 'Solo',
  pilot: 'Pilot',
}

export function SettingsPage() {
  const navigate = useNavigate()
  const [settings, setSettings] = useState<AccountSettings | null>(null)
  const [value, setValue] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  /** null while the session read decides whether the data forms ask for a TOTP code. */
  const [twoFactorEnabled, setTwoFactorEnabled] = useState<boolean | null>(null)

  useEffect(() => {
    let cancelled = false
    setError(null)
    void (async () => {
      try {
        const loaded = await api.getSettings()
        if (cancelled) return
        setSettings(loaded)
        setValue(String(loaded.offlineAlertAfterDays))
      } catch (cause) {
        if (cancelled) return
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The settings could not be loaded.')
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [navigate])

  // Whether 2FA is enrolled decides where the export / delete forms ask for a
  // code — the same session read the two-factor page does.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const result = await authClient.getSession()
      if (cancelled) return
      setTwoFactorEnabled(userTwoFactorEnabled(result.data?.user))
    })()
    return () => {
      cancelled = true
    }
  }, [])

  const save = (event: FormEvent): void => {
    event.preventDefault()
    if (saving) return
    setSaved(false)
    setError(null)
    const days = Number(value)
    if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) {
      setError(`Enter a whole number of days between ${MIN_DAYS} and ${MAX_DAYS}.`)
      return
    }
    setSaving(true)
    void (async () => {
      try {
        const stored = await api.putSettings({ offlineAlertAfterDays: days })
        setSettings(stored)
        setValue(String(stored.offlineAlertAfterDays))
        setSaved(true)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The setting could not be saved.')
      } finally {
        setSaving(false)
      }
    })()
  }

  return (
    <main className="page">
      <h1>Settings</h1>
      {/* add-billing task 3.1: the plan line — the plan is reported by
        GET /api/v1/settings regardless of enforcement (same contract as the
        device heartbeat); plan changes happen on the billing page. */}
      {settings !== null && (
        <p className="muted">
          Plan: {PLAN_LABEL[settings.plan]} — plan, invoices and cancellation are managed on the{' '}
          <Link to={href.billing}>billing page</Link>.
        </p>
      )}
      {settings === null && (
        <p className="muted">
          Plan, invoices and cancellation are managed on the <Link to={href.billing}>billing page</Link>.
        </p>
      )}
      {loading && <p className="muted">Loading settings…</p>}
      {!loading && (
        <>
          <form onSubmit={save} className="stack">
            <label>
              Alert me when my computer has been offline for this many days
              <input
                type="number"
                required
                min={MIN_DAYS}
                max={MAX_DAYS}
                step={1}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value)
                  setSaved(false)
                }}
              />
            </label>
            <p className="muted">
              {settings !== null && settings.offlineAlertAfterDays !== Number(value)
                ? `Currently saving replaces ${settings.offlineAlertAfterDays}. `
                : ''}
              Between {MIN_DAYS} and {MAX_DAYS} days. You get ONE email per offline period — after your computer
              contacts the backend again, a later offline stretch can email once more.
            </p>
            {saved && (
              <p className="notice notice--ok" role="status">
                Saved: you will be alerted after {settings?.offlineAlertAfterDays} day
                {settings?.offlineAlertAfterDays === 1 ? '' : 's'} of silence.
              </p>
            )}
            {error !== null && (
              <p className="notice notice--error" role="status">
                {error}
              </p>
            )}
            <button type="submit" className="button" disabled={saving}>
              {saving ? 'Saving…' : 'Save setting'}
            </button>
          </form>
          <YourDataSection twoFactorEnabled={twoFactorEnabled} />
          <ConnectedAppsSection />
        </>
      )}
    </main>
  )
}

/**
 * Inline message for a failed "Your data" action: the pinned `reauth-failed`
 * 403 reads as one honest sentence (it must NOT send the user to sign-in —
 * that is only for real 401s); everything else speaks for itself.
 */
function actionErrorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof ApiError && cause.code === 'reauth-failed') {
    return 'The password or code was not accepted.'
  }
  return cause instanceof Error ? cause.message : fallback
}

/** The add-account-data-rights actions: export, run-history deletion, account deletion. */
function YourDataSection({ twoFactorEnabled }: { twoFactorEnabled: boolean | null }) {
  return (
    <section className="stack">
      <h2>Your data</h2>
      <ExportForm twoFactorEnabled={twoFactorEnabled} />
      <DeleteRunsForm />
      <DeleteAccountForm twoFactorEnabled={twoFactorEnabled} />
    </section>
  )
}

function ExportForm({ twoFactorEnabled }: { twoFactorEnabled: boolean | null }) {
  const navigate = useNavigate()
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedName, setSavedName] = useState<string | null>(null)
  const askTotp = totpRequired(twoFactorEnabled)

  const download = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setSavedName(null)
    setError(null)
    setBusy(true)
    void (async () => {
      try {
        const exported = await api.exportMyData({ password, totpCode: askTotp ? totpCode : undefined })
        triggerDownload(exported.blob, exported.filename)
        setSavedName(exported.filename)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(actionErrorMessage(cause, 'The data file could not be downloaded.'))
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <form onSubmit={download} className="stack">
      <p className="muted">A JSON file with everything the server holds for your account.</p>
      <label>
        Password
        <input
          type="password"
          required
          autoComplete="current-password"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value)
            setSavedName(null)
          }}
        />
      </label>
      {askTotp && (
        <label>
          Code
          <input
            type="text"
            required
            autoComplete="one-time-code"
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
          />
        </label>
      )}
      {savedName !== null && (
        <p className="notice notice--ok" role="status">
          Downloaded {savedName}.
        </p>
      )}
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      <button type="submit" className="button" disabled={busy}>
        {busy ? 'Preparing download…' : 'Download my data'}
      </button>
    </form>
  )
}

function DeleteRunsForm() {
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [deleted, setDeleted] = useState(false)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setDeleted(false)
    setError(null)
    setBusy(true)
    void (async () => {
      try {
        await api.deleteRunHistory()
        setDeleted(true)
        setConfirming(false)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The run history could not be deleted.')
      } finally {
        setBusy(false)
      }
    })()
  }

  return (
    <form onSubmit={submit} className="stack">
      <p className="muted">Deletes every run result and step log stored for your account on the server.</p>
      {confirming && <p className="muted">Really delete? This cannot be undone.</p>}
      {deleted && (
        <>
          <p className="notice notice--ok" role="status">
            Run history deleted.
          </p>
          <p className="muted">Upcoming scheduled runs keep being monitored — only past results are removed.</p>
        </>
      )}
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      {!confirming ? (
        <button
          type="button"
          className="button button--danger"
          onClick={() => {
            setDeleted(false)
            setConfirming(true)
          }}
        >
          Delete run history
        </button>
      ) : (
        <div className="row">
          <button type="submit" className="button button--danger" disabled={busy}>
            {busy ? 'Deleting…' : 'Yes, delete it'}
          </button>
          <button type="button" className="button button--ghost" disabled={busy} onClick={() => setConfirming(false)}>
            Keep it
          </button>
        </div>
      )}
    </form>
  )
}

function DeleteAccountForm({ twoFactorEnabled }: { twoFactorEnabled: boolean | null }) {
  const navigate = useNavigate()
  const [confirmation, setConfirmation] = useState('')
  const [password, setPassword] = useState('')
  const [totpCode, setTotpCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const askTotp = totpRequired(twoFactorEnabled)

  const submit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setError(null)
    // Client-side gate before any request (same shape as the days check above).
    if (!isDeletePhraseConfirmed(confirmation)) {
      setError('Type "delete my account" exactly as written to confirm.')
      return
    }
    setBusy(true)
    void (async () => {
      try {
        await api.deleteAccount({ password, totpCode: askTotp ? totpCode : undefined, confirmation })
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(actionErrorMessage(cause, 'The account could not be deleted.'))
        setBusy(false)
        return
      }
      // The request was accepted; deletion completes server-side. End the
      // local session (a failed sign-out call still proceeds — the shell's
      // idiom) and show the public confirmation page.
      void authClient
        .signOut()
        .catch(() => undefined)
        .finally(() => navigate(href.accountDeleted))
    })()
  }

  return (
    <form onSubmit={submit} className="stack">
      <p className="muted">
        Permanently deletes the account with its devices, workflows, runs and emails on the server. This cannot
        be undone.
      </p>
      <label>
        Type "delete my account" to confirm
        <input
          type="text"
          required
          autoComplete="off"
          value={confirmation}
          onChange={(e) => setConfirmation(e.target.value)}
        />
      </label>
      <label>
        Password
        <input
          type="password"
          required
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {askTotp && (
        <label>
          Code
          <input
            type="text"
            required
            autoComplete="one-time-code"
            value={totpCode}
            onChange={(e) => setTotpCode(e.target.value)}
          />
        </label>
      )}
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      <button type="submit" className="button button--danger" disabled={busy}>
        {busy ? 'Deleting…' : 'Delete my account'}
      </button>
    </form>
  )
}

/**
 * add-chat-connector task 3.1: "Connected chat apps" (design decision 7).
 * Lists GET /api/v1/connector/apps (only live grants come back) with app
 * name, connected date and last use, and a confirmed Revoke per row (DELETE
 * /api/v1/connector/apps/:clientId). Revoking deletes the tokens
 * immediately — the app's next request is refused (privacy-compliance spec:
 * "Revoked app calls → refused as unauthorized"). The pinned 404
 * (unknown/foreign/already-revoked — the backend deliberately does not
 * distinguish them) is handled as "already disconnected" with a refresh,
 * not an error.
 */
function ConnectedAppsSection() {
  const navigate = useNavigate()
  const [apps, setApps] = useState<ConnectorAppSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [revokedName, setRevokedName] = useState<string | null>(null)
  const [alreadyGone, setAlreadyGone] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const load = useCallback((): void => {
    setError(null)
    void (async () => {
      try {
        setApps(await api.listConnectorApps())
        setNowMs(Date.now())
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The connected apps could not be loaded.')
      }
    })()
  }, [navigate])

  useEffect(() => {
    load()
  }, [load])

  const revoke = (app: ConnectorAppSummary): void => {
    if (revokingId !== null) return
    // The confirm names the app by its CALLBACK vendor (task 3.1), with the
    // registered name only as the vendor-consent page shows it.
    const display = connectorAppDisplayName(app)
    if (!window.confirm(revokeConnectorAppConfirmMessage(display))) return
    setRevokingId(app.clientId)
    setError(null)
    setRevokedName(null)
    setAlreadyGone(false)
    void (async () => {
      try {
        await api.revokeConnectorApp(app.clientId)
        setRevokedName(display)
        load()
      } catch (cause) {
        if (isRevokeNotFound(cause)) {
          // The grant was already gone — show the soft notice; the refetch
          // below paints the honest list.
          setAlreadyGone(true)
          load()
        } else {
          setError(cause instanceof Error ? cause.message : 'The app could not be revoked.')
        }
      } finally {
        setRevokingId(null)
      }
    })()
  }

  return (
    <section className="stack">
      <h2>Connected chat apps</h2>
      <p className="muted">
        Chat apps you have allowed to connect. Revoking signs an app out immediately — its next request is refused.
      </p>
      {apps !== null && apps.length === 0 && <p className="muted">{CONNECTED_APPS_EMPTY}</p>}
      {apps !== null && apps.length > 0 && (
        <table className="table">
          <thead>
            <tr>
              <th>App</th>
              <th>Connected</th>
              <th>Last used</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {apps.map((app) => (
              <tr key={app.clientId}>
                <td>
                  {/* The callback's vendor leads; the self-declared name is
                     secondary (add-chatgpt-connector task 3.1 — a look-alike
                     client cannot borrow a vendor's name). */}
                  {connectorAppDisplayName(app)}
                  {connectorAppRegisteredLine(app) !== null && (
                    <span className="muted"> — {connectorAppRegisteredLine(app)}</span>
                  )}
                </td>
                <td>{formatInstant(app.createdAt) ?? app.createdAt}</td>
                <td>{connectorAppLastUsedLabel(app.lastUsedAt, nowMs)}</td>
                <td>
                  <button
                    type="button"
                    className="button button--danger"
                    onClick={() => revoke(app)}
                    disabled={revokingId !== null}
                  >
                    {revokingId === app.clientId ? 'Revoking…' : 'Revoke'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {revokedName !== null && (
        <p className="notice notice--ok" role="status">
          {revokeConnectorAppDoneMessage(revokedName)}
        </p>
      )}
      {alreadyGone && (
        <p className="notice notice--ok" role="status">
          {REVOKE_ALREADY_GONE_NOTICE}
        </p>
      )}
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
    </section>
  )
}
