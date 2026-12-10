/**
 * Billing page (add-billing task 3.1, thin renderer): upgrade via the
 * provider's hosted checkout, then manage card / invoices / cancellation in
 * the provider's customer portal — labelled "Manage plan & invoices"
 * because the invoice links live in the portal, not on this site. The page
 * NEVER decides the plan itself: a checkout return shows ONLY a processing
 * state (the provider's webhook is the sole source of subscription state),
 * and no session endpoint exposes a plan field in this build, so no plan
 * value is displayed anywhere (honest UI — see the report; a `plan` on
 * GET /settings can follow in review). Decisions live in lib/billingPage.ts
 * and lib/api.ts.
 */

import { useEffect, useState } from 'react'
import { api, isAuthError, type AccountSettings, type CheckoutUrl, type PortalUrl } from '../lib/api'
import { checkoutErrorMessage, isNoBillingProfile, portalErrorMessage } from '../lib/billingPage'
import { href, type Route } from '../lib/router'
import { Link, useNavigate } from '../nav'

export function BillingPage({ route }: { route: Extract<Route, { kind: 'billing' }> }) {
  const navigate = useNavigate()
  const [startingCheckout, setStartingCheckout] = useState(false)
  const [checkoutError, setCheckoutError] = useState<string | null>(null)
  const [openingPortal, setOpeningPortal] = useState(false)
  const [portalNote, setPortalNote] = useState<string | null>(null)
  const [portalError, setPortalError] = useState<string | null>(null)
  // The reported plan (task 3.1) — read from settings like the device reads
  // the heartbeat reply; hidden, never invented, when settings cannot load.
  const [plan, setPlan] = useState<AccountSettings['plan'] | null>(null)

  useEffect(() => {
    void (async () => {
      try {
        setPlan((await api.getSettings()).plan)
      } catch {
        // The upgrade/manage sections below work without it; a 401 is the
        // session gate's business, not this line's.
      }
    })()
  }, [])

  // A return from checkout is ONLY ever this processing state (design
  // decision 5: a return never changes the plan — the webhook does). The
  // link back drops the query and re-checks by hand: if the provider has
  // confirmed meanwhile, the portal below opens; if not, the portal says so.
  if (route.checkoutReturned) {
    return (
      <main className="page">
        <h1>Billing</h1>
        <p className="notice notice--working" role="status">
          Finishing up — we are waiting for the payment provider to confirm your payment.
        </p>
        <p className="muted">
          Your plan updates automatically once the provider confirms, usually within a minute or two.
          Leaving this page does not cancel anything, and nothing on this page can change your plan —
          the confirmation arrives directly from the provider.
        </p>
        <p>
          <Link to={href.billing}>Back to the billing page</Link>
        </p>
      </main>
    )
  }

  const startCheckout = (): void => {
    if (startingCheckout) return
    setCheckoutError(null)
    setStartingCheckout(true)
    void (async () => {
      try {
        const checkout: CheckoutUrl = await api.startCheckout()
        // A full-page hosted checkout: the browser leaves this site, and the
        // provider sends the user back to /billing?checkout=returned.
        window.location.assign(checkout.checkoutUrl)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        setCheckoutError(checkoutErrorMessage(cause))
        setStartingCheckout(false)
      }
    })()
  }

  const openPortal = (): void => {
    if (openingPortal) return
    setPortalNote(null)
    setPortalError(null)
    setOpeningPortal(true)
    void (async () => {
      try {
        const portal: PortalUrl = await api.openPortal()
        window.location.assign(portal.portalUrl)
      } catch (cause) {
        if (isAuthError(cause)) {
          navigate(href.signin, { replace: true })
          return
        }
        if (isNoBillingProfile(cause)) {
          // The expected answer before a first checkout — not an error.
          setPortalNote(
            'There is nothing to manage yet: your account gets its payment profile with its first checkout. Start with the Solo upgrade above — invoices appear in the provider portal after that first payment.',
          )
        } else {
          setPortalError(portalErrorMessage(cause))
        }
        setOpeningPortal(false)
      }
    })()
  }

  return (
    <main className="page">
      <h1>Billing</h1>
      <p className="muted">
        This site never sees your card details: checkout, invoices, card changes and cancellation all
        happen at our payment provider. See the <Link to={href.legalSubprocessors}>subprocessor list</Link>.
      </p>
      {plan !== null && (
        <p className="muted">
          Your plan: <strong>{plan === 'free' ? 'Free' : plan === 'solo' ? 'Solo' : 'Pilot'}</strong>
          {plan !== 'free' ? ' — thanks for supporting the product.' : ' — upgrade below for the server-side features.'}
        </p>
      )}

      <section className="stack">
        <h2>Solo plan</h2>
        <p className="muted">
          Solo adds the parts that run on our servers: email notices, missed-run and offline emails,
          backup and restore, attachments and Watch emails. Everything that runs on your own computer
          stays free.
        </p>
        {checkoutError !== null && (
          <p className="notice notice--error" role="status">
            {checkoutError}
          </p>
        )}
        <button type="button" className="button" onClick={startCheckout} disabled={startingCheckout}>
          {startingCheckout ? 'Starting checkout…' : 'Upgrade to Solo'}
        </button>
      </section>

      <section className="stack">
        <h2>Manage plan &amp; invoices</h2>
        <p className="muted">
          Change your card, download invoices, or cancel — all in the provider&apos;s portal. Cancelling
          stops future charges, and your access runs until the end of the period you already paid for.
        </p>
        {portalNote !== null && (
          <p className="notice" role="status">
            {portalNote}
          </p>
        )}
        {portalError !== null && (
          <p className="notice notice--error" role="status">
            {portalError}
          </p>
        )}
        <button type="button" className="button" onClick={openPortal} disabled={openingPortal}>
          {openingPortal ? 'Opening the portal…' : 'Manage plan & invoices'}
        </button>
      </section>
    </main>
  )
}
