/**
 * The connect page (add-ai-led-building task 2.3): a THIN renderer over
 * lib/connect.ts. The panel opens it with a one-time request in the fragment.
 * Sign-in and sign-up are on this page so the request is not lost on the way;
 * the verification link opens in another tab and this one waits.
 *
 * The button always names the account that will be connected.
 */

import { useEffect, useState, type FormEvent } from 'react'
import { api } from '../lib/api'
import { authClient } from '../lib/authClient'
import {
  ACCOUNT_CHANGED,
  CONNECT_UNAVAILABLE_TEXT,
  connectDevice,
  isUnverifiedRefusal,
  parseConnectHash,
  planConnect,
  readExtensionIds,
  type ConnectRuntime,
} from '../lib/connect'
import { isTwoFactorChallenge } from '../lib/totp'
import { Link } from '../nav'
import { href } from '../lib/router'

type State =
  | { kind: 'checking' }
  | { kind: 'sign-up' }
  | { kind: 'sign-in' }
  | { kind: 'unverified' }
  | { kind: 'totp' }
  | { kind: 'account'; id: string; name: string; email: string }
  | { kind: 'connected' }

function extensionRuntime(): ConnectRuntime | undefined {
  const runtime = (globalThis as { chrome?: { runtime?: ConnectRuntime } }).chrome?.runtime
  return typeof runtime?.sendMessage === 'function' ? runtime : undefined
}

export function ConnectPage() {
  const [plan] = useState(() =>
    planConnect({
      params: parseConnectHash(window.location.hash),
      hasSendMessage: extensionRuntime() !== undefined,
      allowedIds: readExtensionIds(import.meta.env),
      hostname: window.location.hostname,
    }),
  )
  const [state, setState] = useState<State>({ kind: 'checking' })
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const showAccount = async (otherwise: State): Promise<void> => {
    const session = await authClient.getSession().catch(() => null)
    const user = session?.data?.user
    setState(user === undefined ? otherwise : { kind: 'account', id: user.id, name: user.name, email: user.email })
  }

  useEffect(() => {
    if (plan.kind === 'ready') void showAccount({ kind: 'sign-up' })
  }, [plan])

  const act = (work: () => Promise<void>): void => {
    if (busy) return
    setBusy(true)
    setError(null)
    void work()
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'That did not work — try again.'))
      .finally(() => setBusy(false))
  }

  const signIn = async (): Promise<void> => {
    const result = await authClient.signIn.email({ email, password })
    if (result.error !== null) {
      if (isUnverifiedRefusal(result.error)) {
        setState({ kind: 'unverified' })
        return
      }
      setError(result.error.message || `Sign-in failed (HTTP ${result.error.status})`)
      return
    }
    if (isTwoFactorChallenge(result.data)) {
      setState({ kind: 'totp' })
      return
    }
    await showAccount({ kind: 'sign-in' })
  }

  const signUp = async (): Promise<void> => {
    const result = await authClient.signUp.email({ name, email, password })
    if (result.error !== null) {
      setError(result.error.message || `Sign-up failed (HTTP ${result.error.status})`)
      return
    }
    setState({ kind: 'unverified' })
  }

  const submit =
    (work: () => Promise<void>) =>
    (event: FormEvent): void => {
      event.preventDefault()
      act(work)
    }

  const connect = (): void => {
    if (plan.kind !== 'ready' || state.kind !== 'account') return
    const shownUserId = state.id
    act(async () => {
      const outcome = await connectDevice({
        params: plan.params,
        shownUserId,
        currentUserId: async () => (await authClient.getSession()).data?.user.id ?? null,
        issueCode: () => api.issuePairingCode(),
        runtime: extensionRuntime(),
      })
      if (outcome.ok) {
        setState({ kind: 'connected' })
        return
      }
      // Show who is signed in now, so the button never names a stale account.
      if (outcome.error === ACCOUNT_CHANGED) await showAccount({ kind: 'sign-in' })
      setError(outcome.error)
    })
  }

  const useAnother = (): void => {
    act(async () => {
      await authClient.signOut()
      setState({ kind: 'sign-in' })
    })
  }

  const problem = error !== null && (
    <p className="notice notice--error" role="status">
      {error}
    </p>
  )

  if (plan.kind === 'unavailable') {
    return (
      <main className="page">
        <h1>Connect WebChores</h1>
        <p>{CONNECT_UNAVAILABLE_TEXT[plan.reason]}</p>
      </main>
    )
  }

  const emailAndPassword = (newPassword: boolean) => (
    <>
      <label>
        Email
        <input type="email" required autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} />
      </label>
      <label>
        Password
        <input type="password" required minLength={newPassword ? 8 : undefined} autoComplete={newPassword ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} />
      </label>
    </>
  )

  return (
    <main className="page">
      <h1>Connect WebChores</h1>
      {state.kind === 'checking' && <p className="muted">One moment…</p>}
      {state.kind === 'sign-up' && (
        <form onSubmit={submit(signUp)} className="stack">
          <p>Create a free account. WebChores needs it to use the AI.</p>
          <label>
            Name
            <input type="text" required autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          {emailAndPassword(true)}
          {problem}
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Creating account…' : 'Create account'}
          </button>
          <button type="button" className="button button--ghost" onClick={() => setState({ kind: 'sign-in' })}>
            I already have an account
          </button>
        </form>
      )}
      {state.kind === 'sign-in' && (
        <form onSubmit={submit(signIn)} className="stack">
          {emailAndPassword(false)}
          {problem}
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
          <button type="button" className="button button--ghost" onClick={() => setState({ kind: 'sign-up' })}>
            Create a new account
          </button>
          <p className="muted">
            <Link to={href.resetPassword}>Forgot your password?</Link>
          </p>
        </form>
      )}
      {state.kind === 'unverified' && (
        <form onSubmit={submit(signIn)} className="stack">
          <p className="notice notice--ok" role="status">
            Check your email and open the link we sent to {email}. Then come back to this tab.
          </p>
          {problem}
          <button type="submit" className="button" disabled={busy}>
            {busy ? 'Checking…' : 'I opened the link'}
          </button>
        </form>
      )}
      {state.kind === 'totp' && (
        <form
          onSubmit={submit(async () => {
            const result = await authClient.twoFactor.verifyTotp({ code })
            if (result.error !== null) setError(result.error.message || 'The code was not accepted.')
            else await showAccount({ kind: 'sign-in' })
          })}
          className="stack"
        >
          <label>
            6-digit code from your authenticator app
            <input type="text" required autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} />
          </label>
          {problem}
          <button type="submit" className="button" disabled={busy}>
            Verify
          </button>
        </form>
      )}
      {state.kind === 'account' && (
        <div className="stack">
          <p>
            You are signed in as <strong>{state.name}</strong> ({state.email}).
          </p>
          {problem}
          <button type="button" className="button button--big" onClick={connect} disabled={busy}>
            {busy ? 'Connecting…' : 'Connect this Chrome'}
          </button>
          <button type="button" className="button button--ghost" onClick={useAnother} disabled={busy}>
            Use another account
          </button>
        </div>
      )}
      {state.kind === 'connected' && (
        <p className="notice notice--ok" role="status">
          This Chrome is connected. Go back to the WebChores panel — it goes on by itself.
        </p>
      )}
    </main>
  )
}
