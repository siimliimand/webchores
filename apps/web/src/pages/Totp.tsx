/**
 * Two-factor page (thin renderer): TOTP enrolment and disable against the
 * Better Auth two-factor endpoints. Enrolment: password → `two-factor/enable`
 * → QR + secret-as-text + backup codes (shown ONCE, gated by an explicit
 * "I saved them") → confirm with a live code (`verify-totp`). Disable asks
 * for the password. Parsing lives in lib/totp.ts, the QR in lib/qr.ts.
 */

import { useEffect, useState, type FormEvent } from 'react'
import { authClient } from '../lib/authClient'
import { totpUriSvg } from '../lib/qr'
import { parseEnableResult, parseTotpUri, userTwoFactorEnabled, type TotpEnableView } from '../lib/totp'

export function TotpPage() {
  const [enabled, setEnabled] = useState<boolean | null>(null) // null = still checking
  const [checkError, setCheckError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const result = await authClient.getSession()
      if (cancelled) return
      if (result.error !== null) setCheckError(result.error.message ?? 'session check failed')
      else setEnabled(userTwoFactorEnabled(result.data?.user))
    })()
    return () => {
      cancelled = true
    }
  }, [])

  if (checkError !== null) {
    return (
      <p className="notice notice--error" role="status">
        Could not load your session: {checkError}
      </p>
    )
  }
  if (enabled === null) return <p className="muted">Loading…</p>
  return (
    <main className="page page--wide">
      <h1>Two-factor sign-in</h1>
      {enabled ? <DisableSection onDisabled={() => setEnabled(false)} /> : <EnableSection onEnabled={() => setEnabled(true)} />}
    </main>
  )
}

function EnableSection({ onEnabled }: { onEnabled: () => void }) {
  const [password, setPassword] = useState('')
  const [view, setView] = useState<TotpEnableView | null>(null)
  const [savedThem, setSavedThem] = useState(false)
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const startEnrolment = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      const result = await authClient.twoFactor.enable({ password })
      setBusy(false)
      if (result.error !== null) {
        setError(result.error.message !== undefined && result.error.message !== '' ? result.error.message : `Enrolment failed (HTTP ${result.error.status})`)
        return
      }
      const parsed = parseEnableResult(result.data)
      if (parsed === null) {
        setError('The server sent an unexpected enrolment response — nothing was set up.')
        return
      }
      setView(parsed)
    })()
  }

  const confirmCode = (event: FormEvent): void => {
    event.preventDefault()
    if (busy || view === null || !savedThem) return
    setBusy(true)
    setError(null)
    void (async () => {
      const result = await authClient.twoFactor.verifyTotp({ code })
      setBusy(false)
      if (result.error !== null) {
        setError(
          result.error.message !== undefined && result.error.message !== ''
            ? `The code was not accepted: ${result.error.message}`
            : 'The code was not accepted — two-factor is NOT active yet.',
        )
        return
      }
      onEnabled()
    })()
  }

  if (view === null) {
    return (
      <form onSubmit={startEnrolment} className="stack">
        <p className="muted">
          Add a time-based code from an authenticator app on top of your password. First, confirm your password.
        </p>
        <label>
          Password
          <input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error !== null && (
          <p className="notice notice--error" role="status">
            {error}
          </p>
        )}
        <button type="submit" className="button" disabled={busy}>
          {busy ? 'Setting up…' : 'Start enrolment'}
        </button>
      </form>
    )
  }

  const uriInfo = parseTotpUri(view.totpURI)
  const svg = totpUriSvg(view.totpURI)

  return (
    <div className="stack">
      <h2>1. Scan this into your authenticator app</h2>
      <div className="row row--items">
        {svg !== null ? <div className="qr" dangerouslySetInnerHTML={{ __html: svg }} /> : <p className="notice notice--error">The QR code could not be generated — enter the secret below by hand.</p>}
        <div className="stack">
          <p className="muted">Or enter this secret by hand:</p>
          <code className="secret">{uriInfo.secret ?? view.totpURI}</code>
          {uriInfo.issuer !== null && (
            <p className="muted">
              Issuer: {uriInfo.issuer}
              {uriInfo.accountLabel !== null ? ` · Account: ${uriInfo.accountLabel}` : ''}
            </p>
          )}
        </div>
      </div>

      <h2>2. Save your backup codes — they are shown only this once</h2>
      <p className="muted">Each works exactly once, if your authenticator is unavailable.</p>
      <ul className="backup-codes">
        {view.backupCodes.map((backupCode) => (
          <li key={backupCode}>
            <code>{backupCode}</code>
          </li>
        ))}
      </ul>
      <label className="check-line">
        <input type="checkbox" checked={savedThem} onChange={(e) => setSavedThem(e.target.checked)} />
        I saved the backup codes somewhere safe
      </label>

      <h2>3. Confirm with a code from the app</h2>
      <form onSubmit={confirmCode} className="stack">
        <label>
          Code
          <input type="text" required autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
        </label>
        {error !== null && (
          <p className="notice notice--error" role="status">
            {error}
          </p>
        )}
        <button type="submit" className="button" disabled={busy || !savedThem}>
          {busy ? 'Checking…' : savedThem ? 'Finish enabling' : 'Save the backup codes first'}
        </button>
      </form>
    </div>
  )
}

function DisableSection({ onDisabled }: { onDisabled: () => void }) {
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      const result = await authClient.twoFactor.disable({ password })
      setBusy(false)
      if (result.error !== null) {
        setError(result.error.message !== undefined && result.error.message !== '' ? result.error.message : `Could not disable (HTTP ${result.error.status})`)
        return
      }
      onDisabled()
    })()
  }

  return (
    <div className="stack">
      <p className="notice notice--ok" role="status">
        Two-factor sign-in is on: sign-in asks for an authenticator code (or a backup code).
      </p>
      <form onSubmit={onSubmit} className="stack">
        <p className="muted">Turning it off asks for your password.</p>
        <label>
          Password
          <input type="password" required autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error !== null && (
          <p className="notice notice--error" role="status">
            {error}
          </p>
        )}
        <button type="submit" className="button button--danger" disabled={busy}>
          {busy ? 'Disabling…' : 'Disable two-factor'}
        </button>
      </form>
    </div>
  )
}
