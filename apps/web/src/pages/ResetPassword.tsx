/**
 * Password reset (thin renderer), both halves of the flow on one route:
 * without a token — the request form (Better Auth emails a reset link that
 * redirects back here WITH the token); with a token — the set-new-password
 * form. In dev the console mailer prints the email (token included) to the
 * server log.
 */

import { useState, type FormEvent } from 'react'
import { href, type Route } from '../lib/router'
import { authClient } from '../lib/authClient'
import { Link } from '../nav'

export function ResetPasswordPage({ route }: { route: Extract<Route, { kind: 'reset-password' }> }) {
  return route.token === null ? <RequestForm /> : <SetForm token={route.token} />
}

function RequestForm() {
  const [email, setEmail] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      // The email's reset link lands back on this page with the token,
      // which the API validates as a trusted redirect target.
      const result = await authClient.requestPasswordReset({
        email,
        redirectTo: `${window.location.origin}${href.resetPassword}`,
      })
      setBusy(false)
      if (result.error !== null) {
        setError(
          result.error.message !== undefined && result.error.message !== ''
            ? result.error.message
            : `The request failed (HTTP ${result.error.status})`,
        )
        return
      }
      setDone(true)
    })()
  }

  return (
    <main className="page">
      <h1>Reset your password</h1>
      {done ? (
        <>
          <p className="notice notice--ok" role="status">
            Check your email — a reset link was sent (it works for one hour).
          </p>
          <p className="muted">Running locally: the email prints to the backend&rsquo;s server log instead.</p>
        </>
      ) : (
        <form onSubmit={onSubmit} className="stack">
          <label>
            Email
            <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          {error !== null && (
            <p className="notice notice--error" role="status">
              {error}
            </p>
          )}
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Sending…' : 'Send a reset link'}
          </button>
          <p className="muted">
            <Link to={href.signin}>Back to sign-in</Link>
          </p>
        </form>
      )}
    </main>
  )
}

function SetForm({ token }: { token: string }) {
  const [newPassword, setNewPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      const result = await authClient.resetPassword({ newPassword, token })
      setBusy(false)
      if (result.error !== null) {
        setError(
          result.error.message !== undefined && result.error.message !== ''
            ? `The password was not changed: ${result.error.message}`
            : 'The password was not changed — the link may have expired. Request a fresh one.',
        )
        return
      }
      setDone(true)
    })()
  }

  return (
    <main className="page">
      <h1>Choose a new password</h1>
      {done ? (
        <>
          <p className="notice notice--ok" role="status">
            Your password is changed — every remembered browser was signed out. Sign in with the new password.
          </p>
          <p className="muted">
            <Link to={href.signin}>Go to sign-in</Link>
          </p>
        </>
      ) : (
        <form onSubmit={onSubmit} className="stack">
          <label>
            New password
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
            />
          </label>
          {error !== null && (
            <p className="notice notice--error" role="status">
              {error}
            </p>
          )}
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Saving…' : 'Set password'}
          </button>
        </form>
      )}
    </main>
  )
}
