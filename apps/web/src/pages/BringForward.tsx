/**
 * Bring-forward landing page (task 6.3, design.md decision 10) — the page
 * the sign-in email links to. A THIN renderer: every decision lives in
 * lib/bringForward.ts (parse the link, plan the action, send, name the
 * outcome). On load it either messages the extension through
 * `externally_connectable` or shows the honest fallback sentence; no fake
 * successes, no alert().
 *
 * Moved verbatim out of App.tsx when the app grew routes (task 9.10) — the
 * logic and behaviour are unchanged, and so are lib/bringForward.ts and its
 * tests.
 */

import { useEffect, useState } from 'react'
import {
  detectSendMessage,
  outcomeView,
  parseSearchParams,
  planBringForward,
  sendMessageToExtension,
  type BringForwardOutcomeView,
  type BringForwardPlan,
} from '../lib/bringForward'

/** Computed ONCE — the link does not change while the page is open. */
function useBringForward(): { plan: BringForwardPlan; site: string | null; view: BringForwardOutcomeView } {
  const [plan] = useState(() =>
    planBringForward({ params: parseSearchParams(window.location.search), hasSendMessage: detectSendMessage() }),
  )
  const [view, setView] = useState<BringForwardOutcomeView>(() =>
    outcomeView(plan.kind === 'send' ? { state: 'working' } : { state: 'fallback' }),
  )

  useEffect(() => {
    if (plan.kind !== 'send') return
    let cancelled = false
    void (async () => {
      const outcome = await sendMessageToExtension(plan.extId, plan.message)
      if (cancelled) return
      if (!outcome.ok) setView(outcomeView({ state: 'error', detail: outcome.error ?? undefined }))
      else if (!outcome.reply.ok) setView(outcomeView({ state: 'error', detail: outcome.reply.error }))
      else setView(outcomeView({ state: 'ok' }))
    })()
    return () => {
      cancelled = true
    }
  }, [plan])

  return { plan, site: plan.kind === 'send' ? plan.message.site : null, view }
}

export function BringForwardPage() {
  const { plan, site, view } = useBringForward()
  return (
    <main className="page">
      <h1>WebChores: Browser Workflow Automation</h1>
      {site !== null && (
        <p className="site-line">
          A site needs you to sign in: <strong>{site}</strong>
        </p>
      )}
      <p className={`notice notice--${view.status}`} role="status">
        {view.text}
      </p>
      {plan.kind === 'fallback' && plan.reason === 'missing-site' && (
        <p className="muted">The link you followed was incomplete — use the link from the sign-in email.</p>
      )}
      <p className="muted">You can close this tab afterwards.</p>
    </main>
  )
}
