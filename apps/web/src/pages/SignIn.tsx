/**
 * Sign-in page (thin renderer): email + password → on success, into the
 * app; when the response is the two-factor challenge
 * (`{twoFactorRedirect: true}` + challenge cookie, see lib/totp.ts), show
 * the authenticator-code input with a backup-code alternative. The session
 * check afterwards is the gate's job — we just navigate to '/'.
 */

import { useState, type FormEvent } from 'react'
import { href } from '../lib/router'
import { authClient } from '../lib/authClient'
import { isTwoFactorChallenge } from '../lib/totp'
import { Link, useNavigate } from '../nav'

type Mode =
  | { kind: 'form' }
  | { kind: 'totp'; useBackupCode: boolean }

export function SignInPage() {
  const navigate = useNavigate()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [mode, setMode] = useState<Mode>({ kind: 'form' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const errorText = (message: string | undefined, fallback: string): string =>
    message !== undefined && message !== '' ? message : fallback

  const onCredentials = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      const result = await authClient.signIn.email({ email, password })
      setBusy(false)
      if (result.error !== null) {
        setError(errorText(result.error.message, `Sign-in failed (HTTP ${result.error.status})`))
        return
      }
      if (isTwoFactorChallenge(result.data)) {
        // The password was right; the challenge cookie is set. A code
        // completes the sign-in (backup code works too).
        setMode({ kind: 'totp', useBackupCode: false })
        setCode('')
        return
      }
      navigate(href.dashboard)
    })()
  }

  const onCode = (event: FormEvent): void => {
    event.preventDefault()
    if (busy || mode.kind !== 'totp') return
    setBusy(true)
    setError(null)
    void (async () => {
      const result =
        mode.useBackupCode === true
          ? await authClient.twoFactor.verifyBackupCode({ code })
          : await authClient.twoFactor.verifyTotp({ code })
      setBusy(false)
      if (result.error !== null) {
        setError(errorText(result.error.message, `The code was not accepted (HTTP ${result.error.status})`))
        return
      }
      navigate(href.dashboard)
    })()
  }

  return (
    <main className="page">
      <h1>Sign in</h1>
      {mode.kind === 'form' ? (
        <form onSubmit={onCredentials} className="stack">
          <label>
            Email
            <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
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
          {error !== null && (
            <p className="notice notice--error" role="status">
              {error}
            </p>
          )}
          <div className="row">
            <button type="submit" className="button" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in'}
            </button>
            <Link to={href.resetPassword} className="muted">
              Forgot your password?
            </Link>
          </div>
        </form>
      ) : (
        <form onSubmit={onCode} className="stack">
          <p className="muted">Enter the {mode.useBackupCode ? 'backup code' : '6-digit code from your authenticator app'}.</p>
          <label>
            {mode.useBackupCode ? 'Backup code' : 'Code'}
            <input
              type="text"
              required
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          {error !== null && (
            <p className="notice notice--error" role="status">
              {error}
            </p>
          )}
          <div className="row">
            <button type="submit" className="button" disabled={busy}>
              {busy ? 'Checking…' : 'Verify'}
            </button>
            <button
              type="button"
              className="button button--ghost"
              onClick={() => {
                setMode({ kind: 'totp', useBackupCode: !mode.useBackupCode })
                setCode('')
                setError(null)
              }}
            >
              {mode.useBackupCode ? 'Use an authenticator code instead' : 'Use a backup code instead'}
            </button>
          </div>
        </form>
      )}
      <p className="muted">
        No account yet? <Link to={href.signup}>Sign up</Link>.
      </p>
    </main>
  )
}
