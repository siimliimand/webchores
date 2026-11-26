/**
 * Sign-up page (thin renderer): name + email + password → Better Auth's
 * sign-up; success means "check your email" (the backend requires email
 * verification before any sign-in). In development the backend's console
 * mailer prints the verification email — token included — to the server
 * log, which is the honest dev-loop note below.
 */

import { useState, type FormEvent } from 'react'
import { href } from '../lib/router'
import { authClient } from '../lib/authClient'
import { Link } from '../nav'

export function SignUpPage() {
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      const result = await authClient.signUp.email({ name, email, password })
      setBusy(false)
      if (result.error !== null) {
        setError(result.error.message !== undefined && result.error.message !== '' ? result.error.message : `Sign-up failed (HTTP ${result.error.status})`)
        return
      }
      setDone(email)
    })()
  }

  return (
    <main className="page">
      <h1>Sign up</h1>
      {done !== null ? (
        <>
          <p className="notice notice--ok" role="status">
            Check your email — a verification link was sent to {done}. Sign in once you have clicked it.
          </p>
          <p className="muted">
            Running locally: the backend&rsquo;s console mailer prints the email (token included) to the server log
            instead of sending it — copy the link from there.
          </p>
          <p className="muted">
            <Link to={href.signin}>Go to sign-in</Link>
          </p>
        </>
      ) : (
        <form onSubmit={onSubmit} className="stack">
          <label>
            Name
            <input type="text" required autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label>
            Email
            <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
          </label>
          <label>
            Password
            <input
              type="password"
              required
              minLength={8}
              autoComplete="new-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error !== null && (
            <p className="notice notice--error" role="status">
              {error}
            </p>
          )}
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Creating account…' : 'Create account'}
          </button>
          <p className="muted">
            Already have an account? <Link to={href.signin}>Sign in</Link>.
          </p>
        </form>
      )}
    </main>
  )
}
