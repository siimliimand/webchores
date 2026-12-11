/**
 * Builder view (add-guided-builder tasks 4.1/4.4, panel half): the BUILD
 * start screen over the shared session machinery. The session renderer,
 * the state hook, the route picker, the key settings and the standing
 * choices live in the shared modules (BuilderSessionPane /
 * BuilderStartControls) so the EDIT view composes the same pieces — one
 * session shape, one renderer.
 *
 * The start screen: goal + optional workflow name + route (hosted or the
 * user's own key) + the two standing answers. The session starts on the
 * ACTIVE tab (teaching-loop spec "Session started on the start page"), so
 * the screen says so before the click. Every status after start renders in
 * the shared pane — including the first-request privacy gate and the
 * debug "Request and cost" totals.
 *
 * `null` replies render the honest "the background did not answer" line;
 * nothing throws, no alert().
 */

import { useCallback, useState } from 'react'
import type { DraftingProviderId } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import * as api from '../api'
import { validateBuilderStart } from '../builder-logic'
import type { PlanPanelState } from '../plan-logic'
import { BuilderSessionPane, useBuilderSession, type Feedback } from './BuilderSessionPane'
import { BuilderKeySettings, BuilderRoutePicker, BuilderStandingChoices, useDraftingKeys, type BuilderRouteChoice } from './BuilderStartControls'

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
  const { keys, reload: reloadKeys } = useDraftingKeys()

  // Start screen state.
  const [goal, setGoal] = useState('')
  const [name, setName] = useState('')
  const [route, setRoute] = useState<BuilderRouteChoice | null>(null)
  const [nothingFound, setNothingFound] = useState<NothingFoundAction | null>(null)
  const [several, setSeveral] = useState<SeveralAction | null>(null)

  // Key settings state (saving goes through the background so the origin
  // permission stays in the click; the key is never echoed back).
  const [keyProvider, setKeyProvider] = useState<DraftingProviderId>('anthropic')
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [modelInput, setModelInput] = useState('')
  const [keyNotice, setKeyNotice] = useState<Feedback | null>(null)

  const startSession = async (): Promise<void> => {
    if (route === null || nothingFound === null || several === null) return
    const valid = validateBuilderStart({ goal, name })
    if (!valid.ok) {
      setNotice({ kind: 'error', text: valid.error })
      return
    }
    await run(() => api.builderStart({ goal: goal.trim(), name: name.trim(), provider: route, standingAnswers: { nothingFound, several } }))
  }

  const saveKey = async (): Promise<void> => {
    const provider = keyProvider
    const model = modelInput.trim()
    setKeyNotice(null)
    try {
      // The gesture lives HERE: the origin permission is requested from
      // the click before any message leaves the panel (decision 8).
      const granted = await api.requestProviderOriginPermission(provider)
      const reply = await api.draftingConfigureKey(provider, apiKeyInput, model)
      if (reply === null) {
        setKeyNotice({ kind: 'error', text: 'The background did not answer — the key was not saved.' })
        return
      }
      if (!reply.ok) {
        setKeyNotice({ kind: 'error', text: reply.error ?? 'The key could not be saved.' })
        return
      }
      const originGranted = reply.originGranted ?? granted
      setApiKeyInput('')
      setKeyNotice(
        originGranted
          ? { kind: 'info', text: `Key saved for ${provider} — model ${model}.` }
          : {
              kind: 'error',
              text: 'Key saved, but the site permission for the provider was NOT granted — a key session cannot send until it is granted. Remove the key or grant the permission and save again.',
            },
      )
      await reloadKeys()
    } finally {
      // (no session busy state — the key settings are local operations)
    }
  }

  const removeKey = async (provider: DraftingProviderId): Promise<void> => {
    setKeyNotice(null)
    try {
      const reply = await api.draftingRemoveKey(provider)
      if (reply === null || !reply.ok) {
        setKeyNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the key was not removed.' })
        return
      }
      setKeyNotice({ kind: 'info', text: `Key removed — the ${provider} site permission was released with it.` })
      await reloadKeys()
    } finally {
      // (no session busy state — the key settings are local operations)
    }
  }

  if (loadState === 'loading') {
    return (
      <section className="builder" aria-label="Build a workflow">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back to workflows
        </button>
        <p className="muted">Loading the builder state…</p>
      </section>
    )
  }
  if (loadState === 'unavailable') {
    return (
      <section className="builder" aria-label="Build a workflow">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back to workflows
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
  const started = route !== null && nothingFound !== null && several !== null

  return (
    <section className="builder" aria-label="Build a workflow">
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back to workflows
      </button>
      <h1 className="approval-title">Build a workflow</h1>
      <p className="muted">
        Describe the job in your own words. The AI proposes one step at a time on this page, you approve each one, and at the end the steps become a workflow
        you review and approve.
      </p>
      {topNotice}

      <h2 className="section-title">The goal</h2>
      <textarea
        className="field-input builder-goal-input"
        rows={3}
        aria-label="What should the workflow do?"
        placeholder="e.g. download last month’s invoice PDF"
        value={goal}
        onChange={(event) => setGoal(event.target.value)}
      />
      <input
        type="text"
        className="field-input"
        aria-label="Workflow name"
        placeholder="Workflow name, e.g. Monthly invoice"
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <p className="muted">The session starts on the page open in the current tab — open the page the job begins on first.</p>

      <h2 className="section-title">Choose the AI route</h2>
      <BuilderRoutePicker route={route} setRoute={setRoute} keys={keys} plan={plan} busy={busy} />

      <BuilderKeySettings
        keys={keys}
        keyProvider={keyProvider}
        setKeyProvider={setKeyProvider}
        apiKeyInput={apiKeyInput}
        setApiKeyInput={setApiKeyInput}
        modelInput={modelInput}
        setModelInput={setModelInput}
        keyNotice={keyNotice}
        setKeyNotice={setKeyNotice}
        busy={busy}
        onSaveKey={() => void saveKey()}
        onRemoveKey={(provider) => void removeKey(provider)}
      />

      <h2 className="section-title">Two questions before we start</h2>
      <BuilderStandingChoices nothingFound={nothingFound} several={several} onNothingFound={setNothingFound} onSeveral={setSeveral} />

      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          data-start-builder
          onClick={() => void startSession()}
          disabled={busy || !started || goal.trim() === '' || name.trim() === ''}
        >
          Start the session
        </button>
      </div>
      {!started && <p className="muted">Pick a route and answer both questions above to start.</p>}
    </section>
  )
}
