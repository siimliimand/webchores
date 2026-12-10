/**
 * The chat connector's consent page (add-chat-connector task 3.1). The
 * @better-auth/mcp plugin sends an authenticated user here from
 * /api/auth/oauth2/authorize with the FULL signed authorize query; the page
 * states plainly what the connector can and cannot do (privacy spec: "a
 * signed-in consent that lists what the connector can do"), then POSTs the
 * decision to /api/auth/oauth2/consent and follows the returned callback
 * URL out of the SPA (window.location.assign). All parsing and copy lives
 * in lib/connectorConsent.ts (pure, tested); this is a thin renderer.
 * Deliberately NOT in the nav — the page is only reached from the OAuth
 * flow, and there is no invented resume: starting again from the chat app
 * replays the whole signed chain (contract 1).
 */

import { useMemo, useState } from 'react'
import { isAuthError, postConsentDecision } from '../lib/api'
import {
  CONSENT_CANNOT_DO,
  CONSENT_CAN_DO,
  CONSENT_INVALID_MESSAGE,
  CONSENT_RETENTION_SENTENCE,
  buildConsentBody,
  consentDecisionErrorMessage,
  parseConsentQuery,
} from '../lib/connectorConsent'
import { href, type Route } from '../lib/router'
import { Link } from '../nav'

export function ConnectorConsentPage({ route }: { route: Extract<Route, { kind: 'connector-consent' }> }) {
  const view = useMemo(() => parseConsentQuery(route.oauthQuery), [route.oauthQuery])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [signedOut, setSignedOut] = useState(false)
  /** The backend's callback URL we are following out of the SPA. */
  const [following, setFollowing] = useState<string | null>(null)

  const decide = (accept: boolean): void => {
    if (busy || view === null) return
    if (buildConsentBody(accept, route.oauthQuery) === null) {
      // The route handed us a blank query — the parser would have refused
      // it; this is the same honest dead end.
      setError(CONSENT_INVALID_MESSAGE)
      return
    }
    setBusy(true)
    setError(null)
    setSignedOut(false)
    void (async () => {
      try {
        const redirect = await postConsentDecision({ accept, oauthQuery: route.oauthQuery })
        // Leave the SPA entirely: the url is the chat vendor's callback with
        // the code/state/iss (accept) or error=access_denied (deny).
        setFollowing(redirect.url)
        window.location.assign(redirect.url)
      } catch (cause) {
        if (isAuthError(cause)) {
          // The session expired between the gate's check and this POST. The
          // plugin's redirect chain resumes when the user starts again from
          // the chat app — no invented resume mechanism here (contract 1).
          setSignedOut(true)
        } else {
          setError(consentDecisionErrorMessage(cause))
        }
        setBusy(false)
      }
    })()
  }

  if (view === null) {
    return (
      <main className="page">
        <h1>Connect a chat app</h1>
        <p className="notice notice--error" role="status">
          {CONSENT_INVALID_MESSAGE}
        </p>
      </main>
    )
  }

  // parseConsentQuery already applied the CONSENT_FALLBACK_APP_NAME fallback.
  const appName = view.clientName

  return (
    <main className="page">
      <h1>Connect {appName}?</h1>
      <p className="muted">
        {appName} is asking to connect to your account so it can help you draft workflows in chat. After you answer,
        you go back to <code>{view.callbackHost}</code> to finish.
      </p>
      {view.scope !== null && <p className="muted">Access requested: {view.scope}.</p>}
      <div className="stack">
        <h2>What {appName} can do</h2>
        <ul className="consent-list">
          {CONSENT_CAN_DO.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <h2>What {appName} cannot do</h2>
        <ul className="consent-list">
          {CONSENT_CANNOT_DO.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p className="muted">{CONSENT_RETENTION_SENTENCE}</p>
      </div>
      {signedOut && (
        <p className="notice notice--error" role="status">
          You are signed out. <Link to={href.signin}>Sign in</Link>, then start again from your chat app — that brings
          you back here.
        </p>
      )}
      {error !== null && (
        <p className="notice notice--error" role="status">
          {error}
        </p>
      )}
      {following !== null ? (
        <p className="muted" role="status">
          Sending you back to {view.callbackHost}…
        </p>
      ) : (
        <div className="row">
          <button type="button" className="button" disabled={busy} onClick={() => decide(true)}>
            {busy ? 'Sending…' : 'Allow'}
          </button>
          <button type="button" className="button button--ghost" disabled={busy} onClick={() => decide(false)}>
            No thanks
          </button>
        </div>
      )}
    </main>
  )
}
