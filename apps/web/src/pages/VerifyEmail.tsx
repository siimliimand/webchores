/**
 * Verify-email landing (thin renderer): the verification email's link can
 * point here (`/verify-email?token=…`), and the page completes the
 * verification with the Better Auth client on load. Without a token it says
 * so honestly and offers the way back.
 */

import { useEffect, useState } from 'react'
import { href, type Route } from '../lib/router'
import { authClient } from '../lib/authClient'
import { Link } from '../nav'

type State =
  | { kind: 'working' }
  | { kind: 'ok' }
  | { kind: 'error'; message: string }

export function VerifyEmailPage({ route }: { route: Extract<Route, { kind: 'verify-email' }> }) {
  const [state, setState] = useState<State>({ kind: 'working' })

  useEffect(() => {
    const token = route.token
    if (token === null) {
      setState({ kind: 'error', message: 'This page is for the link in your verification email — it carried no token.' })
      return
    }
    let cancelled = false
    void (async () => {
      const result = await authClient.verifyEmail({ query: { token } })
      if (cancelled) return
      if (result.error !== null) {
        setState({
          kind: 'error',
          message:
            result.error.message !== undefined && result.error.message !== ''
              ? `The address was not verified: ${result.error.message}`
              : 'The address was not verified — the link may have expired or was already used.',
        })
      } else {
        setState({ kind: 'ok' })
      }
    })()
    return () => {
      cancelled = true
    }
  }, [route.token])

  return (
    <main className="page">
      <h1>Email verification</h1>
      {state.kind === 'working' && <p className="muted">Verifying your address…</p>}
      {state.kind === 'ok' && (
        <>
          <p className="notice notice--ok" role="status">
            Your email address is verified. You can sign in now.
          </p>
          <p className="muted">
            <Link to={href.signin}>Go to sign-in</Link>
          </p>
        </>
      )}
      {state.kind === 'error' && (
        <p className="notice notice--error" role="status">
          {state.message} You can sign up again or request a fresh link.
        </p>
      )}
    </main>
  )
}
