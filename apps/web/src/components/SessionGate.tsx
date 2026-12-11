/**
 * The session gate + app shell. `RequireSession` checks the Better Auth
 * session once on mount (loading sentence → signed-in content, unauthenticated
 * → redirect to /signin); `Shell` draws the plain nav bar (Dashboard /
 * Devices / Pair / Two-factor) with the sign-out button. Thin renderers —
 * the session client and routing live in lib/.
 */

import { useEffect, useState, type ReactNode } from 'react'
import { href } from '../lib/router'
import { authClient } from '../lib/authClient'
import { Link, useNavigate } from '../nav'

type GateState =
  | { kind: 'loading' }
  | { kind: 'anon' }
  | { kind: 'auth' }
  | { kind: 'error'; message: string }

/**
 * `anonymous`, when given, replaces the /signin redirect: visitors without a
 * session see it instead (the public landing page at `/`), and the loading
 * state renders nothing so neither audience sees a flash of the other page.
 * A failed session check also shows `anonymous` rather than an error.
 */
export function RequireSession({ children, anonymous }: { children: ReactNode; anonymous?: ReactNode }) {
  const navigate = useNavigate()
  const [state, setState] = useState<GateState>({ kind: 'loading' })

  useEffect(() => {
    let cancelled = false
    void authClient
      .getSession()
      .then((result) => {
        if (cancelled) return
        if (result.error !== null) {
          setState({ kind: 'error', message: result.error.message ?? result.error.statusText ?? 'session check failed' })
        } else {
          setState(result.data === null ? { kind: 'anon' } : { kind: 'auth' })
        }
      })
      .catch((cause: unknown) => {
        if (!cancelled) setState({ kind: 'error', message: cause instanceof Error ? cause.message : 'session check failed' })
      })
    return () => {
      cancelled = true
    }
  }, [])

  useEffect(() => {
    if (state.kind === 'anon' && anonymous === undefined) navigate(href.signin, { replace: true })
  }, [state, navigate, anonymous])

  if (anonymous !== undefined) {
    // A failed session check on the public page still shows the public page.
    if (state.kind === 'anon' || state.kind === 'error') return <>{anonymous}</>
    if (state.kind === 'loading') return null
  }

  if (state.kind === 'auth') {
    return (
      <>
        <Shell />
        <main className="page page--wide">{children}</main>
      </>
    )
  }
  return (
    <main className="page">
      {state.kind === 'loading' && <p className="muted">Checking your session…</p>}
      {state.kind === 'anon' && <p className="muted">Not signed in — taking you to the sign-in page…</p>}
      {state.kind === 'error' && (
        <p className="notice notice--error" role="status">
          Could not check your session: {state.message}
        </p>
      )}
    </main>
  )
}

function Shell() {
  const navigate = useNavigate()
  const [signingOut, setSigningOut] = useState(false)

  const signOut = (): void => {
    if (signingOut) return
    setSigningOut(true)
    void authClient
      .signOut()
      .catch(() => undefined) // a failed network call still ends the local UI session honestly below
      .finally(() => navigate(href.signin))
  }

  return (
    <header className="topbar">
      <nav className="topnav" aria-label="Main">
        <Link to={href.dashboard}>Dashboard</Link>
        <Link to={href.devices}>Devices</Link>
        <Link to={href.settings}>Settings</Link>
        <Link to={href.pairing}>Pair a device</Link>
        <Link to={href.totp}>Two-factor</Link>
      </nav>
      <button type="button" className="button button--ghost" onClick={signOut}>
        {signingOut ? 'Signing out…' : 'Sign out'}
      </button>
    </header>
  )
}
