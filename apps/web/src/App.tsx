/**
 * App root (task 9.10): the hand-rolled router + session gate. Routes come
 * from lib/router.ts (pure, tested); protected pages mount inside
 * RequireSession, which checks the Better Auth session once and redirects
 * anonymous visitors to /signin. The bring-forward landing page stays
 * PUBLIC and byte-for-byte unchanged in behaviour (see pages/BringForward).
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { href, isProtectedRoute, parseRoute, type Route } from './lib/router'
import { NavigateProvider, type NavigateFn } from './nav'
import { RequireSession } from './components/SessionGate'
import { BringForwardPage } from './pages/BringForward'
import { GoogleFilePage } from './pages/GoogleFile'
import { ConnectPage } from './pages/Connect'
import { SignInPage } from './pages/SignIn'
import { SignUpPage } from './pages/SignUp'
import { VerifyEmailPage } from './pages/VerifyEmail'
import { ResetPasswordPage } from './pages/ResetPassword'
import { TotpPage } from './pages/Totp'
import { PairingPage } from './pages/Pairing'
import { DevicesPage } from './pages/Devices'
import { SettingsPage } from './pages/Settings'
import { ConnectorConsentPage } from './pages/ConnectorConsent'
import { BillingPage } from './pages/Billing'
import { AccountDeletedPage } from './pages/AccountDeleted'
import { LegalPrivacyPage } from './pages/LegalPrivacy'
import { LegalSubprocessorsPage } from './pages/LegalSubprocessors'
import { LegalTermsPage } from './pages/LegalTerms'
import { DashboardPage } from './pages/Dashboard'
import { WorkflowRunsPage } from './pages/WorkflowRuns'
import { RunDetailPage } from './pages/RunDetail'
import { LandingPage } from './pages/Landing'
import { Link } from './nav'

function NotFoundPage() {
  return (
    <main className="page">
      <h1>Page not found</h1>
      <p className="muted">
        There is nothing at this address. <Link to={href.dashboard}>Go to the dashboard</Link>.
      </p>
    </main>
  )
}

function RoutePage({ route }: { route: Route }) {
  switch (route.kind) {
    case 'signin':
      return <SignInPage />
    case 'signup':
      return <SignUpPage />
    case 'verify-email':
      return <VerifyEmailPage route={route} />
    case 'reset-password':
      return <ResetPasswordPage route={route} />
    case 'totp':
      return <TotpPage />
    case 'pairing':
      return <PairingPage />
    case 'devices':
      return <DevicesPage />
    case 'settings':
      return <SettingsPage />
    case 'connector-consent':
      return <ConnectorConsentPage route={route} />
    case 'billing':
      return <BillingPage route={route} />
    case 'account-deleted':
      return <AccountDeletedPage />
    case 'legal-privacy':
      return <LegalPrivacyPage />
    case 'legal-subprocessors':
      return <LegalSubprocessorsPage />
    case 'legal-terms':
      return <LegalTermsPage />
    case 'dashboard':
      return <DashboardPage />
    case 'workflow-runs':
      return <WorkflowRunsPage route={route} />
    case 'run-detail':
      return <RunDetailPage route={route} />
    case 'bring-forward':
      return <BringForwardPage />
    case 'google-file':
      return <GoogleFilePage />
    case 'connect':
      return <ConnectPage />
    case 'not-found':
      return <NotFoundPage />
  }
}

export function App() {
  const [hrefText, setHrefText] = useState(() => window.location.pathname + window.location.search)

  useEffect(() => {
    const onPopState = (): void => {
      setHrefText(window.location.pathname + window.location.search)
    }
    window.addEventListener('popstate', onPopState)
    return () => {
      window.removeEventListener('popstate', onPopState)
    }
  }, [])

  const navigate = useCallback<NavigateFn>((to, opts) => {
    if (opts?.replace === true) window.history.replaceState(null, '', to)
    else window.history.pushState(null, '', to)
    setHrefText(to)
    window.scrollTo(0, 0)
  }, [])

  const route = useMemo(
    () => parseRoute(window.location.pathname, window.location.search),
    [hrefText],
  )

  // `/` is the dashboard for signed-in users and the public landing page
  // for everyone else (no redirect to /signin there).
  const content = isProtectedRoute(route) ? (
    <RequireSession anonymous={route.kind === 'dashboard' ? <LandingPage /> : undefined}>
      <RoutePage route={route} />
    </RequireSession>
  ) : (
    <RoutePage route={route} />
  )

  return (
    <NavigateProvider navigate={navigate}>
      {content}
      {route.kind !== 'bring-forward' && route.kind !== 'google-file' && route.kind !== 'connect' && route.kind !== 'dashboard' && (
        <footer className="app-footer">
          <Link to={href.bringForward}>Bring-forward landing page</Link>
        </footer>
      )}
    </NavigateProvider>
  )
}
