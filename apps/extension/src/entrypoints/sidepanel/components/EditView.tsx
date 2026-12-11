/**
 * Edit view (add-guided-builder task 4.2): "request a change to an
 * approved workflow in your own words". The session/protocol contract
 * landed EDIT mode: `builder-start` accepts `workflowId` + `editRequest`
 * (goal omitted) and the session runs with `mode: 'edit'` in the SHARED
 * session pane — the first-request privacy gate, the questions, the
 * proposals of a step-by-step continuation, and `draft-ready` with the
 * change note + replay result. The stored draft then hands off to the
 * EXISTING approval screen (`onDraftValid` → App loads the stored version
 * and opens the approval screen, which leads with the diff — reused,
 * never rebuilt).
 *
 * The start form: the request box, the SAME route picker (hosted + own key
 * only) and the two standing answers with the sensible edit defaults
 * preselected. The build-specific pick arming hides inside the pane (the
 * edit loop's own controls stay). A failed START renders the honest
 * refusal fallback — the reply's error text beside it; nothing is sent on
 * a validation refusal.
 *
 * I/O: one storage read for the record (the snapshot carries no docs) plus
 * the builder messages; the stored-draft card below reviews a PREVIOUS
 * draft the same way.
 */

import { useCallback, useEffect, useState } from 'react'
import type { DraftingProviderId } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import type { BuilderResultReply } from '../../../lib/protocol'
import { loadWorkflowRecord } from '../../../lib/stores'
import * as api from '../api'
import {
  EDIT_STANDING_DEFAULTS,
  EDIT_START_FAILED_NOTICE,
  editStartPayload,
  toEditDraftView,
  validateEditRequest,
  type EditDraftView,
} from '../edit-logic'
import type { PlanPanelState } from '../plan-logic'
import { BuilderSessionPane, useBuilderSession, type Feedback } from './BuilderSessionPane'
import { BuilderKeySettings, BuilderRoutePicker, BuilderStandingChoices, useDraftingKeys, type BuilderRouteChoice } from './BuilderStartControls'

export interface EditViewProps {
  workflowId: string
  /** Back to the status view (App refreshes). */
  onDone: () => void
  /**
   * The draft's review — session-produced or stored: App loads the stored
   * version and opens the EXISTING approval screen (the diff leads) — the
   * same routing every draft flow uses.
   */
  onDraftValid: (workflowId: string, version: number) => void
  /** The cached plan: the trial line + the plan-required upgrade link. */
  plan?: PlanPanelState | null
}

export function EditView({ workflowId, onDone, onDraftValid, plan = null }: EditViewProps) {
  const controller = useBuilderSession(onDraftValid, plan)
  const { session, loadState, notice, setNotice, busy, run } = controller
  const { keys, reload: reloadKeys } = useDraftingKeys()
  const [record, setRecord] = useState<Awaited<ReturnType<typeof loadWorkflowRecord>> | undefined>(undefined)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [request, setRequest] = useState('')
  const [route, setRoute] = useState<BuilderRouteChoice | null>(null)
  const [nothingFound, setNothingFound] = useState<NothingFoundAction | 'unset'>('unset')
  const [several, setSeveral] = useState<SeveralAction | 'unset'>('unset')

  // Key settings state (shared with the build view's controls).
  const [keyProvider, setKeyProvider] = useState<DraftingProviderId>('anthropic')
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [modelInput, setModelInput] = useState('')
  const [keyNotice, setKeyNotice] = useState<Feedback | null>(null)

  const load = useCallback(async (): Promise<void> => {
    try {
      setRecord(await loadWorkflowRecord(workflowId))
    } catch {
      setLoadError('Could not read the workflow from storage.')
    }
  }, [workflowId])

  useEffect(() => {
    void load()
  }, [load])

  const draft: EditDraftView | null = record !== undefined ? toEditDraftView(record) : null

  const startEditSession = async (): Promise<void> => {
    const valid = validateEditRequest(request)
    if (!valid.ok) {
      setNotice({ kind: 'error', text: valid.error })
      return
    }
    if (route === null) {
      setNotice({ kind: 'error', text: 'Pick a route first — hosted AI or your own key.' })
      return
    }
    // The edit defaults are PRESELECTED ('ask' twice) and changeable — the
    // 'unset' sentinel only survives an untouched form.
    const standingAnswers = {
      nothingFound: (nothingFound === 'unset' ? EDIT_STANDING_DEFAULTS.nothingFound : nothingFound) as NothingFoundAction,
      several: (several === 'unset' ? EDIT_STANDING_DEFAULTS.several : several) as SeveralAction,
    }
    // The reply travels in a HOLDER (not a plain let): TS's control flow
    // cannot see the closure assignment and would narrow it to never.
    const holder: { reply: BuilderResultReply | null } = { reply: null }
    await run(async () => {
      holder.reply = await api.builderStartEdit(
        editStartPayload({
          workflowId,
          name: record?.name ?? workflowId,
          request,
          provider: route,
          standingAnswers,
        }),
      )
      return holder.reply
    })
    // A failed start left no session: the honest fallback renders beside
    // the reply's own error text (applyReply set it; this extends it).
    if (holder.reply !== null && !holder.reply.ok) {
      setNotice({ kind: 'error', text: `${holder.reply.error ?? ''} ${EDIT_START_FAILED_NOTICE}`.trim() })
    }
  }

  const saveKey = async (): Promise<void> => {
    const provider = keyProvider
    const model = modelInput.trim()
    setKeyNotice(null)
    try {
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
      setApiKeyInput('')
      setKeyNotice(reply.originGranted ?? granted ? { kind: 'info', text: `Key saved for ${provider} — model ${model}.` } : {
        kind: 'error',
        text: 'Key saved, but the site permission for the provider was NOT granted — a key session cannot send until it is granted. Remove the key or grant the permission and save again.',
      })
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

  if (loadError !== null) {
    return (
      <section className="edit" aria-label="Edit a workflow">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back to workflows
        </button>
        <p className="notice notice--error" role="alert">
          {loadError}
        </p>
      </section>
    )
  }
  // The session (any status, edit mode) renders in the shared pane — the
  // first-request gate, questions, proposals, draft-ready with the change
  // note, and the hand-off all live there.
  if (loadState === 'ready' && session !== null) {
    return <BuilderSessionPane controller={controller} onDone={onDone} onDraftReady={onDraftValid} plan={plan} />
  }
  if (loadState === 'loading') {
    return (
      <section className="edit" aria-label="Edit a workflow">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back to workflows
        </button>
        <p className="muted">Loading the workflow…</p>
      </section>
    )
  }

  const topNotice =
    notice !== null && (
      <p className={`notice notice--${notice.kind === 'error' ? 'error' : 'ok'}`} role="status" data-edit-notice>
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
  const started = route !== null

  return (
    <section className="edit" aria-label={`Edit ${record?.name ?? workflowId}`}>
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back to workflows
      </button>
      <h1 className="approval-title">
        Edit “{record?.name ?? workflowId}” <span className="muted">{record?.activeVersion !== undefined ? `· version ${record.activeVersion} approved` : ''}</span>
      </h1>

      <h2 className="section-title">What should change?</h2>
      <textarea
        className="field-input builder-goal-input"
        rows={3}
        aria-label="Describe the change in your own words"
        placeholder="e.g. download the PDF instead of the CSV"
        value={request}
        onChange={(event) => setRequest(event.target.value)}
      />
      <div className="actions">
        <button type="button" className="btn btn--primary" data-submit-edit onClick={() => void startEditSession()} disabled={busy || request.trim() === '' || !started}>
          Request the change
        </button>
      </div>
      {topNotice}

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

      <h2 className="section-title">Two answers for the draft</h2>
      <p className="muted">Preselected — change them if this edit needs different answers.</p>
      <BuilderStandingChoices
        nothingFound={nothingFound === 'unset' ? EDIT_STANDING_DEFAULTS.nothingFound : nothingFound}
        several={several === 'unset' ? EDIT_STANDING_DEFAULTS.several : several}
        onNothingFound={setNothingFound}
        onSeveral={setSeveral}
      />
      {!started && <p className="muted">Pick a route above to start.</p>}

      {draft !== null && (
        <div className="card builder-draft-ready" data-edit-draft>
          <h2 className="section-title">A draft is waiting for your review</h2>
          <p className="builder-check-line">Version {draft.version}</p>
          <p>{draft.changeNoteLine}</p>
          <p className={draft.replayPassed === false ? 'notice notice--warn' : 'muted'} role="note">
            {draft.replayLine}
          </p>
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={() => onDraftValid(workflowId, draft.version)}>
              Review and approve
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
