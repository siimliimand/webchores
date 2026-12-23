/**
 * Builder view: the BUILD start screen over the shared session machinery
 * (BuilderSessionPane). The start screen (add-ai-led-building 3.2) asks one
 * thing, what the user wants done, and names the site. It asks for no name, no
 * AI and no key: the name comes from the sentence and the AI from Settings.
 * Starting sends no AI request, and it is the user's agreement that page text
 * goes to the AI, which the sentence beside the button says.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { resolveAiChoice } from '../../../drafting/aiChoice'
import { loadSettings } from '../../../lib/stores'
import * as api from '../api'
import { effectiveBackendOrigin } from '../account-logic'
import { ACTS_ALONE_LINE, HIDDEN_PAGE_LINE, nameFromSentence, NO_PAGE_LINE, PAGE_TEXT_LINE, PAGE_TEXT_LINK_LABEL, START_LABEL, START_QUESTION } from '../builder-logic'
import type { PlanPanelState } from '../plan-logic'
import { useLedSetting } from '../use-led-setting'
import { BuilderSessionPane, useBuilderSession } from './BuilderSessionPane'
import { ConnectAccount } from './ConnectAccount'

/** How often a start that waits for an account is tried again. */
const CONNECT_RETRY_MS = 2_000

export interface BuilderViewProps {
  /** Back to the status view (App refreshes). */
  onDone: () => void
  /**
   * draft-ready / the limit state's kept draft: App loads the stored draft
   * and opens the EXISTING approval screen for { workflowId, version } —
   * the same routing the recorder, drafting and edit flows use.
   */
  onDraftReady: (workflowId: string, version: number) => void
  /** The cached plan + entitlements + trial (App's poll): the trial line + cap links. */
  plan?: PlanPanelState | null
}

export function BuilderView({ onDone, onDraftReady, plan = null }: BuilderViewProps) {
  const controller = useBuilderSession(onDraftReady, plan)
  const { session, loadState, notice, setNotice, busy, run } = controller

  const [sentence, setSentence] = useState('')
  const [page, setPage] = useState<api.StartPage | null | undefined>(undefined)
  const [privacyUrl, setPrivacyUrl] = useState<string | null>(null)
  /** The start that waits for an account: the sentence and the tab stay as they were at the click. */
  const [waiting, setWaiting] = useState<Parameters<typeof api.builderStart>[0] | null>(null)
  const trying = useRef(false)
  const led = useLedSetting()

  useEffect(() => api.watchStartPage(setPage), [])
  useEffect(() => {
    let cancelled = false
    void loadSettings()
      .then((settings) => {
        const origin = effectiveBackendOrigin(settings)
        if (!cancelled && origin !== null) setPrivacyUrl(`${origin}/legal/privacy`)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const tryStart = useCallback(
    async (request: Parameters<typeof api.builderStart>[0]): Promise<void> => {
      const reply = await api.builderStart(request)
      if (reply?.errorKind === 'not-connected') {
        setWaiting(request)
        return
      }
      setWaiting(null)
      await run(async () => reply)
    },
    [run],
  )

  useEffect(() => {
    if (waiting === null) return
    const timer = setInterval(() => {
      if (trying.current) return
      trying.current = true
      void tryStart(waiting).finally(() => {
        trying.current = false
      })
    }, CONNECT_RETRY_MS)
    return () => clearInterval(timer)
  }, [waiting, tryStart])

  const host = page?.host ?? null

  const start = (): void => {
    const goal = sentence.trim()
    if (goal === '' || page === null || page === undefined || host === null) return
    setNotice(null)
    // The permission prompt needs the click itself: it is asked before anything is awaited.
    const access = api.requestBuilderSiteAccess(host)
    void access.then(async (granted) => {
      if (!granted) {
        setNotice({ kind: 'error', text: `WebChores needs your permission for ${host} to work on it.` })
        return
      }
      const provider = resolveAiChoice(await loadSettings(), (await api.readDraftingKeys()) ?? {})
      await tryStart({ goal, name: nameFromSentence(goal), provider, tabId: page.tabId })
    })
  }

  if (loadState === 'loading') {
    return (
      <section className="builder" aria-label="Build a workflow">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <p className="muted">Loading the builder state…</p>
      </section>
    )
  }
  if (loadState === 'unavailable') {
    return (
      <section className="builder" aria-label="Build a workflow">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <p className="notice notice--error" role="alert">
          The guided builder is not available right now — the background did not answer. Reopen this screen in a moment.
        </p>
      </section>
    )
  }

  if (session !== null) {
    return <BuilderSessionPane controller={controller} onDone={onDone} onDraftReady={onDraftReady} plan={plan} />
  }

  const topNotice =
    notice !== null && (
      <p className={`notice notice--${notice.kind === 'error' ? 'error' : 'ok'}`} role="status">
        {notice.text}
        {notice.href !== undefined && (
          <>
            {' '}
            <a href={notice.href} target="_blank" rel="noreferrer">
              See plans and upgrade
            </a>
          </>
        )}
      </p>
    )
  return (
    <section className="builder" aria-label="Build a workflow">
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back
      </button>
      <h2>Build a workflow</h2>
      {topNotice}

      <label>
        {START_QUESTION}
        <textarea
          className="field-input builder-goal-input"
          rows={3}
          placeholder="e.g. download last month’s invoice"
          value={sentence}
          onChange={(event) => setSentence(event.target.value)}
        />
      </label>
      {page !== undefined && (
        <p className={page?.host === null ? 'notice notice--ok' : 'muted'} data-start-site>
          {page === null ? NO_PAGE_LINE : page.host === null ? HIDDEN_PAGE_LINE : `On ${page.host}`}
        </p>
      )}
      <p className="muted">
        {PAGE_TEXT_LINE}
        {privacyUrl !== null && (
          <>
            {' '}
            <a href={privacyUrl} target="_blank" rel="noreferrer">
              {PAGE_TEXT_LINK_LABEL}
            </a>
          </>
        )}
      </p>
      {led === true && (
        <p className="notice notice--warn" data-acts-alone>
          {ACTS_ALONE_LINE}
        </p>
      )}
      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          data-start-builder
          onClick={start}
          disabled={busy || page === null || page === undefined || host === null || sentence.trim() === ''}
        >
          {START_LABEL}
        </button>
      </div>
      {waiting !== null && (
        <div className="card" data-needs-account>
          <p>Your first workflow is free and needs a free account. What you wrote is kept.</p>
          <ConnectAccount />
        </div>
      )}
    </section>
  )
}
