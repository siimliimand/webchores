/**
 * Drafting view (add-own-ai-drafting, panel half — tasks 2.1, 3.1, 3.2, 4.2,
 * 5.2): turns a recording into a validated draft with the user's OWN AI —
 * route D (copy and paste into any chat, unpaired, no key) or route B (the
 * user's own Anthropic/Google key).
 *
 * The panes are a pure function of the background state
 * (drafting-logic.ts `draftingPane`): route choice → disclosure (task 5.2,
 * blocking before the first draft) → standing questions (task 3.1, asked by
 * the product, not the model) → conversation (copy/paste for route D;
 * thinking/questions for route B) → the self-test beat (task 4.1:
 * "Testing the draft on your recording…" while the replay runs, the report
 * on a failure) → limit (task 4.2: report + kept draft, never a discard) →
 * draft_valid (task 10: App opens the approval screen, same hand-off as the
 * recorder draft flow).
 *
 * Types are the REAL protocol (lib/protocol.ts) — the panel-local contract
 * copy is gone (integration). I/O is api.ts's drafting wrappers; every pane
 * renders inline text — no alert(). Polling reuses the panel's 2 s habit
 * but ONLY while an API-route session is live (`active`, or `self_testing`
 * while the replay runs); the manual route is fully event-driven. The API
 * key is a password input, never echoed back: after saving, only provider +
 * model + tested render. THE ORIGIN PERMISSION IS REQUESTED HERE, IN THE
 * CLICK (browser.permissions.request needs the live user gesture — decision
 * 8); the background only verifies the grant.
 */

import { NOT_CONNECTED_LINE } from '../connect-logic'
import { ConnectAccount } from './ConnectAccount'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { DraftingProviderId, SelfTestFailureReport } from '@bwa/drafting'
import type { NothingFoundAction, SeveralAction } from '@bwa/workflow-schema'
import type { DraftingFlowReply, DraftingKeyStatus, DraftingSessionStatus } from '../../../lib/protocol'
import {
  CONNECTOR_PREVIEW_COPY,
  CONNECTOR_ROUTE_HINT,
  CONNECTOR_ROUTE_LABEL,
  CONNECTOR_SETUP_TITLE,
  CONNECTOR_SETUP_URL_LABEL,
  CONNECTOR_SHARE_BUTTON_LABEL,
  CONNECTOR_SHARED_COPY,
  DAY_ATTEMPT_LIMIT,
  HOSTED_DISCLOSURE_LINK_LABEL,
  HOSTED_PLAN_NOTICE,
  HOSTED_ROUTE_HINT,
  HOSTED_ROUTE_LABEL,
  HOSTED_UPGRADE_HINT,
  NOTHING_FOUND_OPTIONS,
  PASTE_ATTEMPT_NOTE,
  QUESTIONS_TRUNCATED_NOTE,
  SELF_TESTING_COPY,
  SEVERAL_OPTIONS,
  SESSION_ATTEMPT_LIMIT,
  UNTESTED_MODEL_WARNING,
  aiCapNoticeCopy,
  attemptCounterText,
  connectorRouteVisible,
  connectorSetupSteps,
  disclosureCopy,
  draftingPane,
  hostedDisclosureCopy,
  hostedRouteVisible,
  joinModelAnswers,
  markedInputsFromRecording,
  toKeySettingsViews,
  toLimitView,
  type StandingOption,
} from '../drafting-logic'
import { onboardingCopy } from '../../../onboarding/copy'
import { isWriteRefusal } from '../../../onboarding/write-refusal'
import { planPrompt, type PlanPanelState } from '../plan-logic'
import * as api from '../api'

/** The panel's polling habit (App.tsx): 2 s, but only while a session is live. */
const POLL_INTERVAL_MS = 2_000

/** The provider route: route D (`manual`), route A (`hosted`), route C (`connector`), or a provider id (route B). */
type DraftingRouteChoice = 'manual' | 'hosted' | 'connector' | DraftingProviderId

/** The drafting state as the view holds it (the `drafting-state` reply + flow-reply updates). */
interface DraftingStateView {
  keys: Record<DraftingProviderId, DraftingKeyStatus | null>
  disclosureSeen: boolean
  hostedDisclosureSeen: boolean
  attempts: { session: number; day: number }
  session: DraftingSessionStatus | null
}

/** The state before the first `drafting-state` answer lands (never rendered — `null` state shows Loading). */
const EMPTY_STATE: DraftingStateView = {
  keys: { anthropic: null, google: null },
  disclosureSeen: true,
  hostedDisclosureSeen: true,
  attempts: { session: SESSION_ATTEMPT_LIMIT, day: DAY_ATTEMPT_LIMIT },
  session: null,
}

export interface DraftingViewProps {
  workflowId: string
  /** Back to the status view (App refreshes). */
  onDone: () => void
  /**
   * Self-test passed / kept draft at the limit: App loads the stored draft
   * and opens the approval screen for { workflowId, version } — the same
   * routing the recorder draft flow uses.
   */
  onDraftValid: (workflowId: string, version: number) => void
  /**
   * add-onboarding (task 2.4): opens the guide focused on the "what
   * version 1 can do" card — rendered ONLY when the notice's error is a
   * write refusal (e.g. an AI draft refused at validation for a write
   * step; isWriteRefusal guards). Optional so existing test renders stay
   * valid.
   */
  onOpenWhatVersion1CanDo?: () => void
  /**
   * The cached plan state (App's poll, api.readPlan): drives the hosted
   * route's visibility (`hostedAiAvailable`), the upgrade prompt at the
   * choice moment (teaching-loop spec: "no request is sent and the panel
   * links to the upgrade page") and the subprocessor link in the route-A
   * disclosure (add-hosted-ai-drafting tasks 3.1/3.2). Optional so existing
   * test renders stay valid — absent reads as "unknown", which stays
   * visible per the picker rule.
   */
  plan?: PlanPanelState | null
  /**
   * add-guided-builder (task 4.3): route D (copy and paste) leaves the
   * primary UI together with the stand-alone recording path — the builder
   * is the default and its picker offers hosted + own key ONLY. Behind the
   * recorderInspect dev flag the route stays available (the code and its
   * tests stay; removal is group 7's task 7.2). Default true keeps every
   * existing render valid.
   */
  manualRouteEnabled?: boolean
}

interface Feedback {
  kind: 'info' | 'error'
  text: string
  /** Optional link rendered under the text (the hosted upgrade path). */
  href?: string
  /** The way on is connecting a free account. */
  connect?: true
}

/** The route choices (task 2.1 + add-hosted-ai-drafting task 3.1 + add-chat-connector task 4.1). Key routes need a configured key; routes A, C and D need none. */
const ROUTE_OPTIONS: ReadonlyArray<{ value: DraftingRouteChoice; label: string; hint: string; keyProvider: DraftingProviderId | null }> = [
  { value: 'manual', label: 'Copy and paste', hint: 'Works with any chat and any plan — no API key. You copy the request, paste the answer back.', keyProvider: null },
  { value: 'hosted', label: HOSTED_ROUTE_LABEL, hint: HOSTED_ROUTE_HINT, keyProvider: null },
  { value: 'connector', label: CONNECTOR_ROUTE_LABEL, hint: CONNECTOR_ROUTE_HINT, keyProvider: null },
  { value: 'anthropic', label: 'Anthropic key', hint: 'Uses your own Anthropic API key, stored on this device only.', keyProvider: 'anthropic' },
  { value: 'google', label: 'Google key', hint: 'Uses your own Google API key, stored on this device only.', keyProvider: 'google' },
]

export function DraftingView({ workflowId, onDone, onDraftValid, onOpenWhatVersion1CanDo, plan, manualRouteEnabled = true }: DraftingViewProps) {
  const [state, setState] = useState<DraftingStateView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [recordingError, setRecordingError] = useState<string | null>(null)
  const [recordingName, setRecordingName] = useState<string | null>(null)
  const [markedInputs, setMarkedInputs] = useState<api.DraftingStartRequest['markedInputs']>([])
  const [notice, setNotice] = useState<Feedback | null>(null)
  const [busy, setBusy] = useState(false)

  // Setup: route choice + standing questions + notes.
  const [route, setRoute] = useState<DraftingRouteChoice | null>(null)
  const [nothingFound, setNothingFound] = useState<NothingFoundAction | null>(null)
  const [several, setSeveral] = useState<SeveralAction | null>(null)
  const [notes, setNotes] = useState('')

  // Key settings expander (route B).
  const [keyProvider, setKeyProvider] = useState<DraftingProviderId>('anthropic')
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [modelInput, setModelInput] = useState('')
  const [keyNotice, setKeyNotice] = useState<Feedback | null>(null)

  // Conversation.
  const [answers, setAnswers] = useState<string[]>([])
  const [answerText, setAnswerText] = useState('')
  const [sentText, setSentText] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Route C (add-chat-connector task 4.1): form → preview → shared. The
  // preview shows EXACTLY the text the upload carries (the background
  // uploads it verbatim — never rebuilt), so "Show what is sent" is
  // literally what is stored (the privacy spec's byte-identical scenario).
  const [connectorStage, setConnectorStage] = useState<'form' | 'preview' | 'shared'>('form')
  const [connectorText, setConnectorText] = useState<string | null>(null)

  // draft_valid hands off to the approval screen exactly once.
  const handedOff = useRef(false)

  /* ---------------------------------------------------------------- */
  /* State loading + the one apply path (incl. the draft_valid exit)   */
  /* ---------------------------------------------------------------- */

  const applySession = useCallback(
    (session: DraftingSessionStatus | null, meta?: Partial<Omit<DraftingStateView, 'session'>>): void => {
      setState((prev) => ({ ...(prev ?? EMPTY_STATE), ...meta, session }))
      // The approval hand-off fires ONLY on a completed session — with the
      // self-test loop (task 4.1) that means the replay PASSED, so the
      // draft the panel opens for review is the tested one.
      const version = session?.status === 'complete' ? session.lastVersion : null
      if (version !== null && !handedOff.current) {
        handedOff.current = true
        onDraftValid(workflowId, version)
      }
    },
    [onDraftValid, workflowId],
  )

  const refreshState = useCallback(async (): Promise<void> => {
    const reply = await api.draftingGetState(workflowId)
    if (reply === null) {
      setLoadError('The background did not answer — the drafting state could not be loaded.')
      return
    }
    applySession(reply.session, {
      keys: reply.keys,
      disclosureSeen: reply.disclosureSeen,
      hostedDisclosureSeen: reply.hostedDisclosureSeen,
      attempts: reply.attemptsRemaining,
    })
  }, [applySession, workflowId])

  /**
   * A flow reply (`drafting-start-result` / `drafting-submit-result`):
   * carries the session AFTER the turn plus the outcome's payload. `ok`
   * false surfaces the honest error text as a notice.
   */
  const applyFlowReply = useCallback(
    (reply: DraftingFlowReply): void => {
      applySession(reply.status ?? null)
      if (!reply.ok) {
        // Route A's server answers (add-hosted-ai-drafting task 3.2) get
        // their plain copies: the cap notice names the scope, the reset
        // time and the other routes; the plan notice keeps the honest
        // "nothing was sent" line (the upgrade link renders beside it).
        if (reply.outcome === 'provider_error' && reply.errorKind === 'ai_cap') {
          setNotice({
            kind: 'error',
            text: aiCapNoticeCopy(reply.capScope ?? 'workflow', reply.resetsAt),
          })
          return
        }
        if (reply.outcome === 'provider_error' && reply.errorKind === 'not_connected') {
          setNotice({ kind: 'error', text: NOT_CONNECTED_LINE, connect: true })
          return
        }
        if (reply.outcome === 'provider_error' && reply.errorKind === 'plan_required') {
          setNotice({ kind: 'error', text: HOSTED_PLAN_NOTICE, ...(plan?.plansUrl ? { href: plan.plansUrl } : {}) })
          return
        }
        setNotice({ kind: 'error', text: reply.error ?? 'The drafting step did not succeed — try again.' })
      }
    },
    [applySession, plan],
  )

  // The recording supplies the draft name and the marked inputs
  // (placeholder + type) that drafting-start carries.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      const reply = await api.getRecording(workflowId)
      if (cancelled) return
      if (reply === null) {
        setRecordingError('The background did not answer — the recording could not be loaded.')
        return
      }
      if (!reply.found || reply.recording === null) {
        setRecordingError(`No recording exists for workflow “${workflowId}” — there is nothing to draft from.`)
        return
      }
      setRecordingName(reply.recording.name)
      setMarkedInputs(markedInputsFromRecording(reply.recording.inputs))
    })()
    return () => {
      cancelled = true
    }
  }, [workflowId])

  useEffect(() => {
    void refreshState()
  }, [refreshState])

  // Poll every 2 s ONLY while an API-route session is live: mid-flight
  // (`active`) or while the draft's self-test replay runs (`self_testing`,
  // task 4.1 — the slow beat between turns). The manual route
  // (awaiting a paste) is fully event-driven.
  const status = state?.session?.status ?? null
  const provider = state?.session?.provider ?? null
  useEffect(() => {
    const live = status === 'self_testing' || (status === 'active' && provider !== 'manual')
    if (!live) return
    let cancelled = false
    const timer = setInterval(() => {
      void (async () => {
        const reply = await api.draftingGetState(workflowId)
        if (!cancelled && reply !== null) applySession(reply.session, { attempts: reply.attemptsRemaining })
      })()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [status, provider, workflowId, applySession])

  // New model questions (a different count) reset the per-question answer boxes.
  const questions = state?.session?.questions
  useEffect(() => {
    const count = questions?.length ?? 0
    setAnswers((prev) => (prev.length === count ? prev : Array.from({ length: count }, () => '')))
  }, [questions])

  /* ---------------------------------------------------------------- */
  /* Actions                                                          */
  /* ---------------------------------------------------------------- */

  const ackDisclosure = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.draftingAckDisclosure()
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the disclosure could not be recorded.' })
        return
      }
      await refreshState()
    } finally {
      setBusy(false)
    }
  }

  // The route-A first-use disclosure (add-hosted-ai-drafting task 3.2):
  // acknowledged once per device, its OWN marker — shown while the hosted
  // route is chosen and never sent past before it.
  const ackHostedDisclosure = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.draftingAckHostedDisclosure()
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the disclosure could not be recorded.' })
        return
      }
      await refreshState()
    } finally {
      setBusy(false)
    }
  }

  const saveKey = async (): Promise<void> => {
    const provider = keyProvider
    const model = modelInput.trim()
    setKeyNotice(null)
    setBusy(true)
    try {
      // The gesture lives HERE: the origin permission is requested from the
      // click before any message leaves the panel (decision 8). The
      // background only verifies the grant afterwards.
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
      // Never echo the key: clear the input; only provider + model + tested show.
      setApiKeyInput('')
      setKeyNotice(
        originGranted
          ? {
              kind: 'info',
              text: `Key saved for ${provider} — model ${model}.${reply.tested === false ? ` ${UNTESTED_MODEL_WARNING}` : ''}`,
            }
          : {
              kind: 'error',
              text: 'Key saved, but the site permission for the provider was NOT granted — drafting with a key cannot send until it is granted. Remove the key or grant the permission and save again.',
            },
      )
      await refreshState()
    } finally {
      setBusy(false)
    }
  }

  const removeKey = async (provider: DraftingProviderId): Promise<void> => {
    setKeyNotice(null)
    setBusy(true)
    try {
      const reply = await api.draftingRemoveKey(provider)
      if (reply === null || !reply.ok) {
        setKeyNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the key was not removed.' })
        return
      }
      setKeyNotice({ kind: 'info', text: `Key removed — the ${provider} site permission was released with it.` })
      await refreshState()
    } finally {
      setBusy(false)
    }
  }

  const startSession = async (): Promise<void> => {
    if (route === null || nothingFound === null || several === null) return
    setBusy(true)
    setNotice(null)
    try {
      // Route C (add-chat-connector task 4.1): no drafting session — build
      // the route-D payload (the SAME builder route D's copy text uses) and
      // show it for preview; the upload happens on the explicit confirm.
      if (route === 'connector') {
        const reply = await api.connectorPrepareShare({
          workflowId,
          notes: notes.trim(),
          standingAnswers: { nothingFound, several },
          markedInputs,
        })
        if (reply === null) {
          setNotice({ kind: 'error', text: 'The background did not answer — the text to share could not be prepared.' })
          return
        }
        if (!reply.ok || reply.text === undefined) {
          setNotice({ kind: 'error', text: reply.error ?? 'The text to share could not be prepared.' })
          return
        }
        setConnectorText(reply.text)
        setConnectorStage('preview')
        return
      }
      const reply = await api.draftingStart({
        workflowId,
        provider: route,
        notes: notes.trim(),
        standingAnswers: { nothingFound, several },
        markedInputs,
      })
      if (reply === null) {
        setNotice({ kind: 'error', text: 'The background did not answer — the drafting session did not start.' })
        return
      }
      applyFlowReply(reply)
    } finally {
      setBusy(false)
    }
  }

  // Route C: upload the EXACT previewed text (pinned contract 1). The
  // reply's `recordingId` confirms the share; the panel then shows the
  // plain upload state and the connector setup steps.
  const shareRecording = async (): Promise<void> => {
    if (connectorText === null) return
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.connectorShareRecording(workflowId, recordingName ?? workflowId, connectorText)
      if (reply === null) {
        setNotice({ kind: 'error', text: 'The background did not answer — the recording was not shared.' })
        return
      }
      if (!reply.ok) {
        setNotice({ kind: 'error', text: reply.error ?? 'The recording could not be shared — try again.' })
        return
      }
      setConnectorStage('shared')
    } finally {
      setBusy(false)
    }
  }

  // Route D: copy the EXACT request text. The text is always inspectable
  // (Show what is sent) before and after copying.
  const copyForChat = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const prepared = state?.session?.copyText ?? sentText
      let text = prepared
      if (text === null) {
        const reply = await api.draftingCopyText(workflowId)
        if (reply === null || reply.text == null) {
          setNotice({ kind: 'error', text: 'The background did not answer — the text to copy is not ready.' })
          return
        }
        text = reply.text
      }
      setSentText(text)
      try {
        await navigator.clipboard.writeText(text)
        setCopied(true)
      } catch {
        setCopied(false)
        setNotice({ kind: 'error', text: 'The text could not be copied automatically — open “Show what is sent” and copy it by hand.' })
      }
    } finally {
      setBusy(false)
    }
  }

  const submitAnswer = async (text: string): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.draftingSubmitAnswer(workflowId, text)
      if (reply === null) {
        setNotice({ kind: 'error', text: 'The background did not answer — the answer was not submitted.' })
        return
      }
      setAnswerText('')
      setCopied(false)
      applyFlowReply(reply)
    } finally {
      setBusy(false)
    }
  }

  const cancelSession = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.draftingCancel(workflowId)
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the session is still open. Try again.' })
        return
      }
      onDone()
    } finally {
      setBusy(false)
    }
  }

  /* ---------------------------------------------------------------- */
  /* Render                                                           */
  /* ---------------------------------------------------------------- */

  if (loadError !== null || recordingError !== null) {
    const text = loadError ?? recordingError ?? ''
    return (
      <section className="drafting" aria-label="Draft with AI">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <p className="notice notice--error" role="alert">
          {text}
        </p>
      </section>
    )
  }
  if (state === null) {
    return (
      <section className="drafting" aria-label="Draft with AI">
        <p className="muted">Loading the drafting state…</p>
      </section>
    )
  }

  const pane = draftingPane(state.disclosureSeen, state.session)
  const keyViews = toKeySettingsViews(state.keys)
  const session = state.session
  const counter = attemptCounterText(state.attempts)
  const backLink = (
    <button type="button" className="btn btn--link" onClick={onDone}>
      ← Back
    </button>
  )
  const heading = (
    <h1 className="approval-title">
      Draft with AI {recordingName !== null && <span className="muted">“{recordingName}”</span>}
    </h1>
  )
  // add-onboarding (task 2.4): the notice's error may be a write refusal
  // (a drafted write step is refused at the validator) — the link to the
  // guide's "what version 1 can do" card rides along, guarded by
  // isWriteRefusal like every other surface.
  const topNotice =
    notice !== null && (
      <>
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
          {notice.kind === 'error' && onOpenWhatVersion1CanDo !== undefined && isWriteRefusal(notice.text) && (
            <>
              {' '}
              <button type="button" className="btn btn--link" onClick={onOpenWhatVersion1CanDo}>
                {onboardingCopy.whatVersion1CanDo.title}
              </button>
            </>
          )}
        </p>
        {notice.connect === true && <ConnectAccount />}
      </>
    )

  // Self-test passed: App switches to the approval screen; this is the beat in between.
  if (pane === 'complete') {
    return (
      <section className="drafting" aria-label="Draft with AI">
        {backLink}
        {heading}
        <p className="muted">A valid draft was created — opening the approval screen…</p>
      </section>
    )
  }

  // Task 5.2: the first-draft disclosure blocks everything until accepted.
  if (pane === 'disclosure') {
    return (
      <section className="drafting" aria-label="Draft with AI — disclosure">
        {backLink}
        {heading}
        {topNotice}
        <div className="card drafting-disclosure">
          <h2 className="section-title">Before your first draft</h2>
          {disclosureCopy().map((line, index) => (
            <p key={index}>{line}</p>
          ))}
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={() => void ackDisclosure()} disabled={busy}>
              I understand — continue
            </button>
          </div>
        </div>
      </section>
    )
  }

  // Task 4.2: the limit pane — plain headline, the report, the KEPT draft.
  if (pane === 'limit' && session !== null) {
    const view = toLimitView(session)
    const keptVersion = view.keptDraftVersion
    return (
      <section className="drafting" aria-label="Drafting stopped">
        {backLink}
        {heading}
        {topNotice}
        <p className="notice notice--error" role="alert">
          {view.headline}
        </p>
        {view.report !== null && <FailureReport report={view.report} />}
        {keptVersion !== null && (
          <div className="card drafting-kept">
            <p>{view.keptDraftCopy}</p>
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={() => onDraftValid(workflowId, keptVersion)}>
                Review your draft
              </button>
            </div>
          </div>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={onDone}>
            Back
          </button>
        </div>
      </section>
    )
  }

  // Route B conversation (thinking = a send mid-flight OR the draft's
  // self-test replay, task 4.1 — the label says which).
  if ((pane === 'thinking' || pane === 'questions') && session !== null) {
    const canSendAnswers = pane === 'questions' && answers.some((answer) => answer.trim() !== '')
    const pendingQuestions = session.questions ?? []
    return (
      <section className="drafting" aria-label="Drafting conversation">
        {backLink}
        {heading}
        {topNotice}
        <p className="drafting-counter">{counter}</p>
        {session.lastReport !== null && <FailureReport report={session.lastReport} />}
        {pane === 'thinking' ? (
          <p className="muted" role="status">{session.status === 'self_testing' ? SELF_TESTING_COPY : 'thinking…'}</p>
        ) : (
          <>
            <h2 className="section-title">The model asks</h2>
            {session.questionsTruncated && (
              <p className="notice notice--warn" role="note">
                {QUESTIONS_TRUNCATED_NOTE}
              </p>
            )}
            <ol className="drafting-model-questions">
              {pendingQuestions.map((question, index) => (
                <li key={index}>
                  <p>{question}</p>
                  <textarea
                    className="field-input"
                    rows={2}
                    aria-label={`Answer to: ${question}`}
                    placeholder="Your answer"
                    value={answers[index] ?? ''}
                    onChange={(event) =>
                      setAnswers((prev) => {
                        const nextAnswers = [...prev]
                        while (nextAnswers.length <= index) nextAnswers.push('')
                        nextAnswers[index] = event.target.value
                        return nextAnswers
                      })
                    }
                  />
                </li>
              ))}
            </ol>
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={() => void submitAnswer(joinModelAnswers(answers))} disabled={busy || !canSendAnswers}>
                Send answers
              </button>
            </div>
            <p className="muted">The next turn runs automatically after your answers.</p>
          </>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={() => void cancelSession()} disabled={busy}>
            Cancel drafting
          </button>
        </div>
      </section>
    )
  }

  // Route D conversation.
  if (pane === 'paste' && session !== null) {
    const shownText = session.copyText ?? sentText
    return (
      <section className="drafting" aria-label="Copy and paste drafting">
        {backLink}
        {heading}
        {topNotice}
        <p className="drafting-counter">{counter}</p>
        {session.lastReport !== null && <FailureReport report={session.lastReport} />}
        <h2 className="section-title">Your request is ready</h2>
        <p className="muted">Copy it into any chat you like, then paste the chat’s answer below.</p>
        <details className="drafting-sent">
          <summary>Show what is sent</summary>
          <pre>{shownText ?? '(the text is not prepared yet)'}</pre>
        </details>
        <div className="actions">
          <button type="button" className="btn btn--primary" onClick={() => void copyForChat()} disabled={busy}>
            Copy the text
          </button>
          {copied && <span className="muted">Copied to the clipboard.</span>}
        </div>
        <p className="muted">{PASTE_ATTEMPT_NOTE}</p>
        <textarea
          className="field-input drafting-answer"
          rows={8}
          aria-label="Pasted answer"
          placeholder="Paste the answer here"
          value={answerText}
          onChange={(event) => setAnswerText(event.target.value)}
        />
        <div className="actions">
          <button type="button" className="btn btn--primary" onClick={() => void submitAnswer(answerText)} disabled={busy || answerText.trim() === ''}>
            Use this answer
          </button>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={() => void cancelSession()} disabled={busy}>
            Cancel drafting
          </button>
        </div>
      </section>
    )
  }

  // Route C conversation (add-chat-connector task 4.1): the preview and the
  // post-share state. No session exists (pane stays 'setup') — these render
  // on the route-C local stage before the setup pane is reached.
  if (route === 'connector' && connectorStage === 'preview' && connectorText !== null) {
    return (
      <section className="drafting" aria-label="Share with your chat app">
        {backLink}
        {heading}
        {topNotice}
        <h2 className="section-title">Your request is ready</h2>
        <p className="muted">{CONNECTOR_PREVIEW_COPY}</p>
        {/* The SAME "Show what is sent" view route D renders before copying —
            reused, not forked: what the user reads here is byte-for-byte what
            the upload stores (privacy-compliance spec). */}
        <details className="drafting-sent">
          <summary>Show what is sent</summary>
          <pre>{connectorText}</pre>
        </details>
        <div className="actions">
          <button type="button" className="btn btn--primary" onClick={() => void shareRecording()} disabled={busy}>
            {CONNECTOR_SHARE_BUTTON_LABEL}
          </button>
          <button
            type="button"
            className="btn"
            onClick={() => {
              setConnectorStage('form')
              setConnectorText(null)
            }}
            disabled={busy}
          >
            Back
          </button>
        </div>
      </section>
    )
  }

  if (route === 'connector' && connectorStage === 'shared') {
    const setupUrl = plan?.connectorMcpUrl ?? null
    return (
      <section className="drafting" aria-label="Shared with your chat app">
        {backLink}
        {heading}
        {topNotice}
        <p className="notice notice--ok" role="status">
          {CONNECTOR_SHARED_COPY}
        </p>
        <div className="card drafting-connector-setup" aria-label={CONNECTOR_SETUP_TITLE}>
          <h2 className="section-title">{CONNECTOR_SETUP_TITLE}</h2>
          {setupUrl !== null ? (
            <>
              <p className="muted">{CONNECTOR_SETUP_URL_LABEL}</p>
              <p>
                <code>{setupUrl}</code>
              </p>
            </>
          ) : (
            <p className="notice notice--warn" role="note">
              The connector URL could not be built from the backend address — check your pairing settings.
            </p>
          )}
          <ol className="drafting-connector-steps">
            {connectorSetupSteps().map((step, index) => (
              <li key={index}>{step}</li>
            ))}
          </ol>
        </div>
        <div className="actions">
          <button type="button" className="btn" onClick={onDone}>
            Done
          </button>
        </div>
      </section>
    )
  }

  // Setup: route choice, key settings, standing questions, notes, Start.
  const standingIncomplete = nothingFound === null || several === null

  // Route A gating (add-hosted-ai-drafting tasks 3.1/3.2): the entry is
  // hidden ONLY on a known backend answer of off; a paired account without
  // the entitlement sees the upgrade prompt AT THE CHOICE MOMENT (spec:
  // "no request is sent and the panel links to the upgrade page"), and an
  // unpaired device sees the value with the plans link (design decision 7).
  // Route C gating (add-chat-connector task 4.1): PAIRED-ONLY — the
  // recording passes through our server under the user's account, so an
  // unpaired device never sees the entry at all.
  const routeOptions = ROUTE_OPTIONS.filter(
    (option) =>
      // add-guided-builder (task 4.3): route D hides with the stand-alone
      // recording path (dev-flag only) — the code stays for group 7.
      (option.value !== 'manual' || manualRouteEnabled) &&
      (option.value !== 'hosted' || hostedRouteVisible(plan?.hostedAiAvailable ?? true)) &&
      (option.value !== 'connector' || connectorRouteVisible(plan)),
  )
  const hostedChosen = route === 'hosted'
  // The upgrade gate fires ONLY on a KNOWN free answer (a contact said so):
  // an unknown plan never blocks the choice — the relay's 402 is the honest
  // teacher, matching resolvePlan's "unknown is not no" rule.
  const hostedNeedsUpgrade = plan?.paired === true && plan.known === true && plan.entitlements.hostedAi === false
  const hostedUpgradePrompt = hostedChosen && hostedNeedsUpgrade ? planPrompt(plan, 'hostedAi') : null
  const hostedUnpaired = hostedChosen && plan?.paired === false
  // The route-A first-use disclosure: shown while the hosted route is
  // chosen and not yet acknowledged — nothing is sent before it.
  const hostedDisclosureNeeded = hostedChosen && !state.hostedDisclosureSeen
  const hostedStartBlocked = hostedChosen && (hostedNeedsUpgrade || hostedUnpaired || hostedDisclosureNeeded)

  return (
    <section className="drafting" aria-label="Draft with AI">
      {backLink}
      {heading}
      {topNotice}

      <h2 className="section-title">Choose how to draft</h2>
      <div className="drafting-routes">
        {routeOptions.map((option) => {
          const keyMissing = option.keyProvider !== null && state.keys[option.keyProvider] == null
          return (
            <label key={option.value} className={`drafting-route${keyMissing ? ' drafting-route--unavailable' : ''}`}>
              <input
                type="radio"
                name="drafting-route"
                value={option.value}
                checked={route === option.value}
                disabled={keyMissing || busy}
                onChange={() => {
                  setRoute(option.value)
                  // Leaving route C leaves its local stage too — a stale
                  // preview must never survive a route switch.
                  if (option.value !== 'connector') {
                    setConnectorStage('form')
                    setConnectorText(null)
                  }
                }}
              />
              <span>
                <strong>{option.label}</strong>
                <br />
                <span className="muted">{keyMissing ? `${option.label} needs a key — add one in Key settings below.` : option.hint}</span>
              </span>
            </label>
          )
        })}
      </div>

      {hostedUpgradePrompt !== null && (
        <div className="card drafting-hosted-plan">
          <p>{hostedUpgradePrompt.text}</p>
          {hostedUpgradePrompt.url !== null && (
            <div className="actions">
              <a className="btn btn--small" href={hostedUpgradePrompt.url} target="_blank" rel="noreferrer">
                See plans and upgrade
              </a>
            </div>
          )}
        </div>
      )}
      {hostedUnpaired && (
        <div className="card drafting-hosted-plan">
          <p>{HOSTED_UPGRADE_HINT} Hosted drafting works on a paired computer with the Solo plan.</p>
          {plan?.plansUrl !== null && plan?.plansUrl !== undefined && (
            <div className="actions">
              <a className="btn btn--small" href={plan.plansUrl} target="_blank" rel="noreferrer">
                See plans and upgrade
              </a>
            </div>
          )}
        </div>
      )}
      {hostedDisclosureNeeded && (
        <div className="card drafting-disclosure" aria-label="Hosted AI disclosure">
          <h2 className="section-title">Before your first hosted draft</h2>
          {hostedDisclosureCopy().map((line, index) => (
            <p key={index}>{line}</p>
          ))}
          {plan?.subprocessorsUrl != null && (
            <p>
              <a href={plan.subprocessorsUrl} target="_blank" rel="noreferrer">
                {HOSTED_DISCLOSURE_LINK_LABEL}
              </a>
            </p>
          )}
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={() => void ackHostedDisclosure()} disabled={busy}>
              I understand — continue
            </button>
          </div>
        </div>
      )}

      <details className="drafting-settings">
        <summary>Key settings</summary>
        {keyViews.length > 0 && (
          <ul className="drafting-keys">
            {keyViews.map((view) => (
              <li key={view.provider} className="drafting-key">
                <p>
                  {view.provider === 'anthropic' ? 'Anthropic' : 'Google'} — model <code>{view.model}</code>{' '}
                  {view.warning !== null ? (
                    <span className="notice notice--warn drafting-inline-warn">{view.warning}</span>
                  ) : (
                    <span className="chip chip--approved">tested</span>
                  )}
                </p>
                <div className="actions">
                  <button type="button" className="btn btn--small" onClick={() => void removeKey(view.provider)} disabled={busy}>
                    Remove key
                  </button>
                </div>
                <p className="muted">Removing the key also releases the {view.provider} site permission.</p>
              </li>
            ))}
          </ul>
        )}
        <div className="drafting-key-form">
          <p className="muted">Add a key (stored on this device only; never shown again after saving):</p>
          <select className="field-input" aria-label="Provider" value={keyProvider} onChange={(event) => setKeyProvider(event.target.value as DraftingProviderId)}>
            <option value="anthropic">Anthropic</option>
            <option value="google">Google</option>
          </select>
          <input
            type="password"
            className="field-input"
            placeholder="API key"
            aria-label="API key"
            autoComplete="off"
            value={apiKeyInput}
            onChange={(event) => setApiKeyInput(event.target.value)}
          />
          <input
            type="text"
            className="field-input"
            placeholder="Model id, e.g. claude-sonnet-5-5"
            aria-label="Model"
            value={modelInput}
            onChange={(event) => setModelInput(event.target.value)}
          />
          <div className="actions">
            <button
              type="button"
              className="btn btn--small btn--primary"
              onClick={() => void saveKey()}
              disabled={busy || apiKeyInput.trim() === '' || modelInput.trim() === ''}
            >
              Save key
            </button>
          </div>
          {keyNotice !== null && (
            <p className={`notice notice--${keyNotice.kind === 'error' ? 'error' : 'ok'}`} role="status">
              {keyNotice.text}
            </p>
          )}
        </div>
      </details>

      {/* Task 3.1: the background writes these answers into the stored draft's `cases` — the model cannot drop them. */}
      <h2 className="section-title">Two questions before we start</h2>
      <StandingQuestion
        legend="What should happen when nothing is found on the page?"
        name="drafting-nothing-found"
        options={NOTHING_FOUND_OPTIONS}
        chosen={nothingFound}
        onChoose={setNothingFound}
      />
      <StandingQuestion
        legend="What should happen when several items match?"
        name="drafting-several"
        options={SEVERAL_OPTIONS}
        chosen={several}
        onChoose={setSeveral}
      />

      <h2 className="section-title">Notes for the draft (optional)</h2>
      <textarea
        className="field-input drafting-notes"
        rows={3}
        aria-label="Notes for the draft"
        placeholder="Anything the AI should know, e.g. “the results table is the second one on the page”"
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
      />

      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void startSession()}
          disabled={busy || route === null || standingIncomplete || recordingError !== null || hostedStartBlocked}
        >
          Start drafting
        </button>
      </div>
      {route !== null && standingIncomplete && <p className="muted">Answer both questions above to start.</p>}
      {route === 'manual' && nothingFound !== null && several !== null && <p className="muted">You will copy the request into a chat and paste the answer back. Each paste counts as one of your 3 attempts this session.</p>}
      {route === 'connector' && nothingFound !== null && several !== null && (
        <p className="muted">You will see exactly what will be shared before anything is uploaded.</p>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* One standing question (task 3.1): asked by the product, required     */
/* ------------------------------------------------------------------ */

interface StandingQuestionProps<V extends StandingOption['value']> {
  legend: string
  name: string
  options: ReadonlyArray<{ value: V; label: string }>
  chosen: V | null
  onChoose: (value: V) => void
}

function StandingQuestion<V extends StandingOption['value']>({ legend, name, options, chosen, onChoose }: StandingQuestionProps<V>) {
  return (
    <fieldset className="drafting-standing">
      <legend>{legend}</legend>
      {options.map((option) => (
        <label key={option.value} className="drafting-option">
          <input type="radio" name={name} value={option.value} checked={chosen === option.value} onChange={() => onChoose(option.value)} />
          <span>{option.label}</span>
        </label>
      ))}
    </fieldset>
  )
}

/* ------------------------------------------------------------------ */
/* The failure report (task 9): named step and check, ReplayReport tone */
/* ------------------------------------------------------------------ */

function FailureReport({ report }: { report: SelfTestFailureReport }) {
  return (
    <div className="card drafting-report" role="note">
      <p className="drafting-report-title">The last attempt failed</p>
      <p>
        Step <code>{report.stepId ?? report.step}</code> — {report.step}{' '}
        <span className="chip replay-chip--failed">{report.check}</span>
      </p>
      {report.message !== undefined && <p className="muted">{report.message}</p>}
    </div>
  )
}
