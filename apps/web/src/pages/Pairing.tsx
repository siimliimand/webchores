/**
 * Pairing page (thin renderer): the big button → POST
 * /api/v1/devices/pairing-code (session cookie) → show the XXXX-XXXX code
 * LARGE with a live expiry countdown and the honest instruction. Issuing a
 * new code replaces the displayed one (the old display is gone; codes die
 * on the server after 10 minutes regardless). Countdown math in lib/time.ts.
 */

import { useEffect, useState } from 'react'
import { api, isAuthError, type PairingCode } from '../lib/api'
import { countdownView } from '../lib/time'
import { useNavigate } from '../nav'
import { href } from '../lib/router'

const TICK_MS = 500

export function PairingPage() {
  const navigate = useNavigate()
  const [issued, setIssued] = useState<PairingCode | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // One tick state so every countdown text re-renders together.
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), TICK_MS)
    return () => window.clearInterval(timer)
  }, [])

  const issue = (): void => {
    if (busy) return
    setBusy(true)
    setError(null)
    void (async () => {
      try {
        const pairingCode = await api.issuePairingCode()
        setIssued(pairingCode)
        setNowMs(Date.now())
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setError(cause instanceof Error ? cause.message : 'The pairing code could not be issued.')
      } finally {
        setBusy(false)
      }
    })()
  }

  const countdown = issued === null ? null : countdownView(issued.expiresAt, nowMs)

  return (
    <main className="page page--wide">
      <h1>Pair a device</h1>
      <p className="muted">
        A pairing code links one Chrome + extension installation to your account. The code works once and expires in
        10 minutes.
      </p>
      <p>
        <button type="button" className="button button--big" onClick={issue} disabled={busy}>
          {busy ? 'Issuing…' : issued === null ? 'Issue a pairing code' : 'Issue a new code'}
        </button>
      </p>
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      {issued !== null && countdown !== null && (
        <section className="pairing-card">
          <p className="muted">Click the WebChores icon in Chrome&rsquo;s toolbar, open Settings → Account and enter this code under &ldquo;Pair this device&rdquo;:</p>
          <p className="pairing-code" aria-live="polite">
            {issued.code}
          </p>
          <p className={countdown.expired ? 'notice notice--error' : 'countdown'} role="status">
            {countdown.expired
              ? 'This code has expired — issue a new one.'
              : `Valid for another ${countdown.text}.`}
          </p>
        </section>
      )}
    </main>
  )
}
