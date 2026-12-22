/**
 * Repair view (add-repair-flow tasks 3.5/3.6, panel half): repairs ONE
 * waiting page-changed run — a step's target broke because the page changed
 * (not-found / ambiguous / list-missing, watches included). The panes are a
 * pure function of the background state (repair-logic.ts `repairPane`):
 * the failure header ("What changed") → route choice (route D copy and
 * paste, route A hosted, route B own key — the SAME stored keys and
 * disclosures as "Draft with AI", reused, not rebuilt) → the conversation
 * (paste for route D; thinking/questions for the AI routes, polled on the
 * panel's 2 s habit ONLY while live) → the proposal (the diff, computed
 * panel-side with `buildApprovalDiff`; Apply when the self-apply gate said
 * yes, "Review and approve" → the approval screen otherwise) → the limit
 * (the kept proposal) → applied. "Do this step myself" arms the hand-over
 * capture (task 3.3); its evidence feeds back into `repair-start` as notes.
 *
 * Types are the REAL protocol (lib/protocol.ts). I/O is api.ts's repair
 * wrappers (+ draftingGetState for the shared keys/disclosures, the same
 * surface DraftingView reads); every pane renders inline text — no alert().
 * The approval hand-off mirrors App's drafting routing exactly: the proposal
 * version is ALREADY stored (imported at proposal time), so approving is
 * just the screen switch — the background's approve-version hook restarts
 * the waiting occurrence afterwards. "Apply repair" restarts the run
 * through the self-apply path; either way the view ends at App's onDone.
 */

import { NOT_CONNECTED_LINE } from '../connect-logic'
import { resolveAiChoice } from '../../../drafting/aiChoice'
import { loadSettings } from '../../../lib/stores'
import { useLedSetting } from '../use-led-setting'
import { LedRepair } from './LedRepair'
import { ConnectAccount } from './ConnectAccount'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import type {
  DraftingKeyStatus,
  DraftingProviderId,
  RepairFailureInfo,
  RepairFlowReply,
  RepairSessionStatus,
} from '../../../lib/protocol'
import {
  HANDOVER_EVIDENCE_COPY,
  HANDOVER_WAITING_COPY,
  PASTE_ATTEMPT_NOTE,
  QUESTIONS_TRUNCATED_NOTE,
  REPAIR_HOSTED_PLAN_NOTICE,
  SCOPE_WIDENED_NOTE,
  attemptCounterText,
  failureHeadline,
  failureKindLabel,
  handoverNextAction,
  joinModelAnswers,
  LET_AI_DECIDE_ANSWER,
  repairCapNoticeCopy,
  repairPane,
  ledRepairQuestion,
  selfApplyRefusalCopy,
  toRepairLimitView,
  type RepairPane,
} from '../repair-logic'
import {
  HOSTED_DISCLOSURE_LINK_LABEL,
  HOSTED_ROUTE_HINT,
  HOSTED_ROUTE_LABEL,
  HOSTED_UPGRADE_HINT,
  disclosureCopy,
  hostedDisclosureCopy,
  hostedRouteVisible,
} from '../drafting-logic'
import { planPrompt, type PlanPanelState } from '../plan-logic'
import { loadWorkflowRecord } from '../../../lib/stores'
import { buildApprovalDiff } from '../view-model'
import { ApprovalDiff, hasApprovalDiffContent } from './ApprovalDiff'
import * as api from '../api'

/** The panel's polling habit (App.tsx): 2 s, but only while the repair is live. */
const POLL_INTERVAL_MS = 2_000

/** The repair route: route D (`manual`), route A (`hosted`), or a provider id (route B). */
type RepairRouteChoice = 'manual' | 'hosted' | DraftingProviderId

/** The repair state as the view holds it (the `repair-state` reply). */
interface RepairStateView {
  found: boolean
  workflowName: string | null
  failure: RepairFailureInfo | null
  session: RepairSessionStatus | null
  /** The STORE_THIN build's honest "not part of this build" text, when the background wrote one. */
  error: string | null
}

/** The state before the first `repair-state` answer lands (never rendered — `null` state shows Loading). */
const EMPTY_STATE: RepairStateView = { found: true, workflowName: null, failure: null, session: null, error: null }

export interface RepairViewProps {
  workflowId: string
  /** The waiting run this repair targets — the session is keyed by it. */
  runId: string
  /** Back to the status view (App refreshes — the restarted run shows there). */
  onDone: () => void
  /**
   * A proposal to approve: App loads the STORED version (the proposal was
   * imported at proposal time — nothing left to import) and opens the
   * approval screen, the same routing as the drafting hand-off. After the
   * approval the background restarts the waiting occurrence.
   */
  onDraftValid: (workflowId: string, version: number) => void
  /**
   * The cached plan state (App's poll, api.readPlan): drives the hosted
   * route's visibility (`hostedAiAvailable`) and the upgrade link beside the
   * plan notice. Optional so existing test renders stay valid — absent reads
   * as "unknown", which stays visible per the picker rule.
   */
  plan?: PlanPanelState | null
}

interface Feedback {
  kind: 'info' | 'error'
  text: string
  /** Optional link rendered under the text (the hosted upgrade path). */
  href?: string
  /** The way on is connecting a free account. */
  connect?: true
}

/** The route choices (the drafting set — repair spends the SAME key budget). */
const ROUTE_OPTIONS: ReadonlyArray<{ value: RepairRouteChoice; label: string; hint: string; keyProvider: DraftingProviderId | null }> = [
  { value: 'manual', label: 'Copy and paste', hint: 'Works with any chat and any plan — no API key. You copy the request, paste the answer back.', keyProvider: null },
  { value: 'hosted', label: HOSTED_ROUTE_LABEL, hint: HOSTED_ROUTE_HINT, keyProvider: null },
  { value: 'anthropic', label: 'Anthropic key', hint: 'Uses your own Anthropic API key, stored on this device only.', keyProvider: 'anthropic' },
  { value: 'google', label: 'Google key', hint: 'Uses your own Google API key, stored on this device only.', keyProvider: 'google' },
]

export function RepairView({ workflowId, runId, onDone, onDraftValid, plan }: RepairViewProps) {
  const [state, setState] = useState<RepairStateView | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [notice, setNotice] = useState<Feedback | null>(null)
  const [busy, setBusy] = useState(false)

  // The SHARED key/disclosure state, read from the drafting surface
  // (repair routes spend the same keys and the same first-use disclosures).
  const [keys, setKeys] = useState<Record<DraftingProviderId, DraftingKeyStatus | null>>({ anthropic: null, google: null })
  const [disclosureSeen, setDisclosureSeen] = useState(true)
  const [hostedDisclosureSeen, setHostedDisclosureSeen] = useState(true)

  // Setup: route choice + notes.
  const [route, setRoute] = useState<RepairRouteChoice | null>(null)
  const [notes, setNotes] = useState('')

  // Conversation.
  const [answers, setAnswers] = useState<string[]>([])
  const [answerText, setAnswerText] = useState('')
  const [sentText, setSentText] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  // Hand-over: the waiting overlay, or the evidence awaiting the user's
  // verdict. `handoverSeqRef` guards against a LATE resolution (a cancelled
  // capture answering after the user already backed out).
  const [handover, setHandover] = useState<{ kind: 'waiting' } | { kind: 'evidence'; evidence: string } | null>(null)
  const handoverSeqRef = useRef(0)

  // The diff baseline, loaded once a proposal exists (the record's stored
  // doc for the proposal's `baselineVersion` — the snapshot carries no docs).
  const [baseline, setBaseline] = useState<{ version: number; doc: WorkflowDocument } | null>(null)

  /* ---------------------------------------------------------------- */
  /* State loading + the flow-reply path                               */
  /* ---------------------------------------------------------------- */

  const refreshState = useCallback(async (): Promise<void> => {
    const reply = await api.repairGetState(runId)
    if (reply === null) {
      setLoadError('The background did not answer — the repair state could not be loaded.')
      return
    }
    setState({
      found: reply.found,
      workflowName: reply.workflowName ?? null,
      failure: reply.failure ?? null,
      session: reply.session,
      error: reply.error ?? null,
    })
  }, [runId])

  /** A flow reply (`repair-start-result` / `repair-submit-result`): the session after the turn + the outcome's payload. */
  const applyFlowReply = useCallback(
    (reply: RepairFlowReply): void => {
      setState((prev) => ({ ...(prev ?? EMPTY_STATE), session: reply.status ?? null }))
      if (!reply.ok) {
        if (reply.outcome === 'provider_error' && reply.errorKind === 'ai_cap') {
          setNotice({ kind: 'error', text: repairCapNoticeCopy(reply.capScope ?? 'workflow', reply.resetsAt) })
          return
        }
        if (reply.outcome === 'provider_error' && reply.errorKind === 'not_connected') {
          setNotice({ kind: 'error', text: NOT_CONNECTED_LINE, connect: true })
          return
        }
        if (reply.outcome === 'provider_error' && reply.errorKind === 'plan_required') {
          setNotice({ kind: 'error', text: REPAIR_HOSTED_PLAN_NOTICE, ...(plan?.plansUrl ? { href: plan.plansUrl } : {}) })
          return
        }
        setNotice({ kind: 'error', text: reply.error ?? 'The repair step did not succeed — try again.' })
      }
    },
    [plan],
  )

  useEffect(() => {
    let cancelled = false
    void (async () => {
      // The repair offer + the SHARED keys/disclosures (one round-trip each,
      // parallel; the drafting reply only feeds keys/disclosures here).
      const [repairReply, draftingReply] = await Promise.all([api.repairGetState(runId), api.draftingGetState(workflowId)])
      if (cancelled) return
      if (repairReply === null) {
        setLoadError('The background did not answer — the repair state could not be loaded.')
        return
      }
      setState({
        found: repairReply.found,
        workflowName: repairReply.workflowName ?? null,
        failure: repairReply.failure ?? null,
        session: repairReply.session,
        error: repairReply.error ?? null,
      })
      if (draftingReply !== null) {
        setKeys(draftingReply.keys)
        setDisclosureSeen(draftingReply.disclosureSeen)
        setHostedDisclosureSeen(draftingReply.hostedDisclosureSeen)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [runId, workflowId])

  // Poll every 2 s ONLY while the repair is live: a route-B send mid-flight
  // or an armed hand-over capture. Route D (awaiting a paste) is fully
  // event-driven, like drafting's manual route.
  const session = state?.session ?? null
  const status = session?.status ?? null
  const provider = session?.provider ?? null
  const handoverWaiting = handover?.kind === 'waiting'
  useEffect(() => {
    const live = handoverWaiting || (status === 'active' && provider !== 'manual')
    if (!live) return
    let cancelled = false
    const timer = setInterval(() => {
      void (async () => {
        const reply = await api.repairGetState(runId)
        if (!cancelled && reply !== null) setState((prev) => ({ ...(prev ?? EMPTY_STATE), session: reply.session }))
      })()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [handoverWaiting, status, provider, runId])

  // New model questions (a different count) reset the per-question answer boxes.
  const questions = session?.questions
  useEffect(() => {
    const count = questions?.length ?? 0
    setAnswers((prev) => (prev.length === count ? prev : Array.from({ length: count }, () => '')))
  }, [questions])

  // The proposal's diff baseline: the record's stored doc for the
  // proposal's `baselineVersion` (the doc the repair revised). Re-read when
  // the baseline changes; a missing record leaves the diff off honestly.
  const baselineVersion = session?.lastProposal?.baselineVersion ?? null
  useEffect(() => {
    if (baselineVersion === null) {
      setBaseline(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const record = await loadWorkflowRecord(workflowId)
        const doc = record?.versions[baselineVersion]?.doc
        if (!cancelled && record !== undefined && doc !== undefined) {
          setBaseline({ version: baselineVersion, doc })
        } else if (!cancelled) {
          setBaseline(null)
        }
      } catch {
        if (!cancelled) setBaseline(null)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [baselineVersion, workflowId])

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
      setDisclosureSeen(true)
    } finally {
      setBusy(false)
    }
  }

  const ackHostedDisclosure = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.draftingAckHostedDisclosure()
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the disclosure could not be recorded.' })
        return
      }
      setHostedDisclosureSeen(true)
    } finally {
      setBusy(false)
    }
  }

  const startRepair = async (providerForStart: RepairRouteChoice, notesOverride?: string): Promise<boolean> => {
    setBusy(true)
    setNotice(null)
    try {
      const trimmedNotes = (notesOverride ?? notes).trim()
      const reply = await api.repairStart({
        runId,
        provider: providerForStart,
        ...(trimmedNotes !== '' ? { notes: trimmedNotes } : {}),
      })
      if (reply === null) {
        setNotice({ kind: 'error', text: 'The background did not answer — the repair session did not start.' })
        return false
      }
      applyFlowReply(reply)
      return reply.ok
    } finally {
      setBusy(false)
    }
  }

  const submitAnswer = async (text: string): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.repairSubmitAnswer(runId, text)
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

  const copyForChat = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const prepared = session?.copyText ?? sentText
      let text = prepared
      if (text === null) {
        const reply = await api.repairCopyText(runId)
        if (reply === null || !reply.ok || reply.text == null) {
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

  const cancelRepair = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.repairCancel(runId)
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the session is still open. Try again.' })
        return
      }
      await refreshState()
    } finally {
      setBusy(false)
    }
  }

  const applyProposal = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.repairApply(runId)
      if (reply === null) {
        setNotice({ kind: 'error', text: 'The background did not answer — the repair was not applied.' })
        return
      }
      if (!reply.ok) {
        setNotice({ kind: 'error', text: reply.error ?? 'The repair could not be applied.' })
        return
      }
      // Applied: the occurrence restarts at the new version — the status
      // list (App's refresh) shows the restarted run, this run stops waiting.
      onDone()
    } finally {
      setBusy(false)
    }
  }

  const stopRun = async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.repairStop(runId)
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the run is still waiting. Try again.' })
        return
      }
      onDone()
    } finally {
      setBusy(false)
    }
  }

  /** Arms the hand-over capture. The session must exist (the hand-over feeds it) — start it first when missing. */
  const doItMyself = async (): Promise<void> => {
    if (session === null && route === null) {
      setNotice({ kind: 'info', text: 'Choose a route above first — the hand-over feeds the repair session.' })
      return
    }
    setNotice(null)
    setBusy(true)
    try {
      if (session === null) {
        // Route D costs no attempt at start; the AI routes send turn 1 —
        // the conversation the hand-over then continues. The guard above
        // named a route (or a session would exist), so this never nulls.
        const providerForStart = route
        if (providerForStart === null) return
        const started = await startRepair(providerForStart)
        if (!started) return
      }
    } finally {
      setBusy(false)
    }
    // The armed capture can wait minutes — `busy` must NOT span it (the
    // waiting pane's Cancel is the way out). A reply after a cancel is
    // stale and dropped via the seq guard.
    const seq = ++handoverSeqRef.current
    setHandover({ kind: 'waiting' })
    const reply = await api.repairHandoverStart(runId)
    if (reply === null || handoverSeqRef.current !== seq) return
    const next = handoverNextAction(reply)
    if (next.action === 'show-proposal') {
      setHandover(null)
      await refreshState()
      return
    }
    if (next.action === 'offer-evidence') {
      setHandover({ kind: 'evidence', evidence: reply.evidence ?? '' })
      return
    }
    setHandover(null)
    if (next.action === 'error') setNotice({ kind: 'error', text: next.message })
  }

  const cancelHandover = async (): Promise<void> => {
    handoverSeqRef.current += 1 // any in-flight reply is now stale
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.repairHandoverCancel(runId)
      if (reply === null || !reply.ok) {
        setNotice({ kind: 'error', text: reply?.error ?? 'The background did not answer — the capture may still be armed. Try again.' })
        return
      }
      setHandover(null)
    } finally {
      setBusy(false)
    }
  }

  /** The evidence flow: the masked capture goes into `repair-start` as notes (the same route the session already uses). */
  const sendEvidence = async (): Promise<void> => {
    if (handover?.kind !== 'evidence') return
    const evidence = handover.evidence
    const providerForStart = session?.provider ?? route
    if (providerForStart === null || providerForStart === undefined) {
      setNotice({ kind: 'info', text: 'Choose a route above first — the notes travel with it.' })
      return
    }
    setHandover(null)
    await startRepair(providerForStart, evidence)
  }

  /* "Fix it" (add-ai-led-building 7.3): the stored AI, no notes, no further click. */
  const led = useLedSetting()
  const [ledProvider, setLedProvider] = useState<RepairRouteChoice | null>(null)
  useEffect(() => {
    if (led !== true) return
    let cancelled = false
    void Promise.all([loadSettings(), api.readDraftingKeys()]).then(([settings, stored]) => {
      const choice = resolveAiChoice(settings, stored ?? {})
      if (!cancelled) {
        setLedProvider(choice)
        setRoute(choice)
      }
    })
    return () => {
      cancelled = true
    }
  }, [led])
  const ledNeedsAgreement = ledProvider === 'hosted' ? !hostedDisclosureSeen : ledProvider !== null && !disclosureSeen
  const ledStarted = useRef(false)
  useEffect(() => {
    if (led !== true || ledProvider === null || ledNeedsAgreement || ledStarted.current) return
    if (state === null || !state.found || state.session !== null) return
    ledStarted.current = true
    void startRepair(ledProvider)
  }, [led, ledProvider, ledNeedsAgreement, state])

  /* ---------------------------------------------------------------- */
  /* Render                                                           */
  /* ---------------------------------------------------------------- */

  if (loadError !== null) {
    return (
      <section className="drafting" aria-label="Repair a broken step">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <p className="notice notice--error" role="alert">
          {loadError}
        </p>
      </section>
    )
  }
  if (state === null) {
    return (
      <section className="drafting" aria-label="Repair a broken step">
        <p className="muted">Loading the repair state…</p>
      </section>
    )
  }

  const pane: RepairPane = repairPane(state.found, state.session)
  const counter = session !== null ? attemptCounterText(session.attemptsRemaining) : null
  const backLink = (
    <button type="button" className="btn btn--link" onClick={onDone}>
      ← Back
    </button>
  )
  const heading = (
    <h1 className="approval-title">
      Repair {state.workflowName !== null ? <span className="muted">“{state.workflowName}”</span> : ''}
    </h1>
  )
  const failureBlock =
    state.failure !== null ? (
      <div className="card drafting-report" role="note">
        <p>{failureHeadline(state.failure) ?? failureKindLabel(state.failure.kind)}</p>
        {state.failure.message !== '' && <p className="muted">{state.failure.message}</p>}
      </div>
    ) : (
      <p className="muted">A step no longer matches the page — the run waits for a repair.</p>
    )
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
        </p>
        {notice.connect === true && <ConnectAccount />}
      </>
    )

  // The run is not waiting anymore (or repair is unavailable in this build).
  if (pane === 'gone') {
    return (
      <section className="drafting" aria-label="Repair a broken step">
        {backLink}
        {heading}
        {state.error !== null && (
          <p className="notice notice--error" role="alert">
            {state.error}
          </p>
        )}
        <p className="muted">This run is not waiting anymore — it ended, resumed or was repaired.</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onDone}>
            Back
          </button>
        </div>
      </section>
    )
  }

  // Applied: the run restarts at the fixed version (App's refresh shows it).
  if (pane === 'complete') {
    return (
      <section className="drafting" aria-label="Repair applied">
        {backLink}
        {heading}
        <p className="muted">The repair was applied — the run restarts from the beginning with the fixed version.</p>
        <div className="actions">
          <button type="button" className="btn" onClick={onDone}>
            Back
          </button>
        </div>
      </section>
    )
  }

  // Hand-over overlays: while the capture is armed, or with evidence to send.
  if (handoverWaiting) {
    return (
      <section className="drafting" aria-label="Capture by hand">
        {heading}
        {topNotice}
        <p role="status">{HANDOVER_WAITING_COPY}</p>
        <p className="muted">The run keeps waiting meanwhile.</p>
        <div className="actions">
          <button type="button" className="btn" onClick={() => void cancelHandover()} disabled={busy}>
            Cancel
          </button>
        </div>
      </section>
    )
  }
  if (handover?.kind === 'evidence') {
    return (
      <section className="drafting" aria-label="Captured notes">
        {heading}
        {topNotice}
        <p>{HANDOVER_EVIDENCE_COPY}</p>
        <details className="drafting-sent">
          <summary>Show what was captured</summary>
          <pre>{handover.evidence}</pre>
        </details>
        <div className="actions">
          <button type="button" className="btn btn--primary" onClick={() => void sendEvidence()} disabled={busy}>
            Send this to the repair
          </button>
          <button type="button" className="btn" onClick={() => setHandover(null)} disabled={busy}>
            Discard
          </button>
        </div>
      </section>
    )
  }

  if (led === true && ledProvider !== null && (pane === 'idle' || pane === 'thinking' || pane === 'questions' || pane === 'proposing')) {
    const proposal = session?.lastProposal ?? null
    const doc = proposal === null ? null : api.asWorkflowDocument(proposal.doc)
    const diff = doc !== null && baseline !== null ? buildApprovalDiff(doc, baseline) : null
    return (
      <>
        {topNotice}
        <LedRepair
          pane={pane}
          broken={state.failure !== null ? (failureHeadline(state.failure) ?? failureKindLabel(state.failure.kind)) : 'A step no longer works because the page changed.'}
          question={ledRepairQuestion(baseline?.doc ?? null, doc)}
          questions={session?.questions ?? []}
          disclosure={ledNeedsAgreement ? (ledProvider === 'hosted' ? hostedDisclosureCopy() : disclosureCopy()) : null}
          details={diff !== null ? <ApprovalDiff baselineVersion={diff.baselineVersion} changes={diff.changes} note={doc?.changeNote ?? null} /> : null}
          busy={busy}
          onAgree={() => void (ledProvider === 'hosted' ? ackHostedDisclosure() : ackDisclosure())}
          onYes={() => {
            if (proposal === null) return
            if (proposal.selfApply.ok) void applyProposal()
            else onDraftValid(workflowId, proposal.version)
          }}
          onSend={(words) => void startRepair(ledProvider, words)}
          onAnswer={(words) => void submitAnswer(words)}
          onShow={() => void doItMyself()}
          onBack={onDone}
        />
      </>
    )
  }

  // Task 4.2 mirrored: the limit pane — plain headline and the KEPT proposal.
  if (pane === 'limit' && session !== null) {
    const view = toRepairLimitView(session)
    const keptVersion = view.keptVersion
    return (
      <section className="drafting" aria-label="Repair stopped">
        {backLink}
        {heading}
        {failureBlock}
        {topNotice}
        <p className="notice notice--error" role="alert">
          {view.headline}
        </p>
        {keptVersion !== null && (
          <div className="card drafting-kept">
            <p>{view.keptCopy}</p>
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={() => onDraftValid(workflowId, keptVersion)}>
                Review and approve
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

  // The proposal pane: the diff, the scope flag, and the apply/approve verdict.
  if (pane === 'proposing' && session !== null && session.lastProposal !== null) {
    const proposal = session.lastProposal
    const doc = api.asWorkflowDocument(proposal.doc)
    const diff = doc !== null && baseline !== null ? buildApprovalDiff(doc, baseline) : null
    const note = doc?.changeNote ?? null
    const showDiff = diff !== null && hasApprovalDiffContent(diff.changes, note)
    return (
      <section className="drafting" aria-label="Repair proposal">
        {backLink}
        {heading}
        {failureBlock}
        {topNotice}
        {proposal.scopeWidened && (
          <p className="notice notice--warn" role="note">
            {SCOPE_WIDENED_NOTE}
          </p>
        )}
        {showDiff && diff !== null ? (
          <ApprovalDiff baselineVersion={diff.baselineVersion} changes={diff.changes} note={note} />
        ) : (
          <p className="muted">The repaired version {proposal.version} is stored — the diff could not be built on this device.</p>
        )}
        {/* Apply is offered ONLY when the self-apply gate said yes; a refused
            proposal shows the gate's honest reason and the approval routing
            (the same screen switch as the drafting hand-off). */}
        {proposal.selfApply.ok ? (
          <>
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={() => void applyProposal()} disabled={busy}>
                Apply repair
              </button>
            </div>
            <p className="muted">Applying restarts this run from the beginning with the repaired version.</p>
          </>
        ) : (
          <>
            <p className="muted">{selfApplyRefusalCopy(proposal.selfApply.reason)}</p>
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={() => onDraftValid(workflowId, proposal.version)} disabled={busy}>
                Review and approve
              </button>
            </div>
            <p className="muted">Approving the draft restarts the run with the new version.</p>
          </>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={() => void doItMyself()} disabled={busy}>
            Do this step myself
          </button>
          <button type="button" className="btn" onClick={onDone} disabled={busy}>
            Back
          </button>
        </div>
      </section>
    )
  }

  // Route B conversation (thinking = a send mid-flight).
  if ((pane === 'thinking' || pane === 'questions') && session !== null) {
    const canSendAnswers = pane === 'questions' && answers.some((answer) => answer.trim() !== '')
    const pendingQuestions = session.questions ?? []
    return (
      <section className="drafting" aria-label="Repair conversation">
        {backLink}
        {heading}
        {failureBlock}
        {topNotice}
        <p className="drafting-counter">{counter}</p>
        {pane === 'thinking' ? (
          <p className="muted" role="status">
            thinking…
          </p>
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
              <button type="button" className="btn" onClick={() => void submitAnswer(LET_AI_DECIDE_ANSWER)} disabled={busy}>
                I don’t know, let the AI decide
              </button>
            </div>
            <p className="muted">The repair continues after your answer. You see the fix before it is used.</p>
          </>
        )}
        <div className="actions">
          <button type="button" className="btn" onClick={() => void cancelRepair()} disabled={busy}>
            Cancel repair
          </button>
        </div>
      </section>
    )
  }

  // Route D conversation.
  if (pane === 'paste' && session !== null) {
    const shownText = session.copyText ?? sentText
    return (
      <section className="drafting" aria-label="Copy and paste repair">
        {backLink}
        {heading}
        {failureBlock}
        {topNotice}
        <p className="drafting-counter">{counter}</p>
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
          <button type="button" className="btn" onClick={() => void cancelRepair()} disabled={busy}>
            Cancel repair
          </button>
        </div>
      </section>
    )
  }

  // Setup: route choice (the drafting disclosures gate the AI routes),
  // notes, Start repair, Do this step myself, Stop.
  const routeOptions = ROUTE_OPTIONS.filter((option) => option.value !== 'hosted' || hostedRouteVisible(plan?.hostedAiAvailable ?? true))
  const hostedChosen = route === 'hosted'
  // The upgrade gate fires ONLY on a KNOWN free answer (a contact said so) —
  // an unknown plan never blocks the choice; the relay's 402 is the honest
  // teacher, matching resolvePlan's "unknown is not no" rule.
  const hostedNeedsUpgrade = plan?.paired === true && plan.known === true && plan.entitlements.hostedAi === false
  const hostedUpgradePrompt = hostedChosen && hostedNeedsUpgrade ? planPrompt(plan, 'hostedAi') : null
  const hostedUnpaired = hostedChosen && plan?.paired === false
  const hostedDisclosureNeeded = hostedChosen && !hostedDisclosureSeen
  const keyDisclosureNeeded = route !== null && route !== 'manual' && route !== 'hosted' && !disclosureSeen
  const hostedStartBlocked = hostedChosen && (hostedNeedsUpgrade || hostedUnpaired || hostedDisclosureNeeded)
  // A route whose first-use disclosure is still unseen blocks the start (the
  // drafting rule — nothing is sent before its disclosure) until the card
  // below is accepted.
  const disclosureBlocked = hostedDisclosureNeeded || keyDisclosureNeeded

  return (
    <section className="drafting" aria-label="Repair a broken step">
      {backLink}
      {heading}
      {failureBlock}
      {topNotice}

      <h2 className="section-title">Choose how to repair</h2>
      <div className="drafting-routes">
        {routeOptions.map((option) => {
          const keyMissing = option.keyProvider !== null && keys[option.keyProvider] == null
          return (
            <label key={option.value} className={`drafting-route${keyMissing ? ' drafting-route--unavailable' : ''}`}>
              <input
                type="radio"
                name="repair-route"
                value={option.value}
                checked={route === option.value}
                disabled={keyMissing || busy}
                onChange={() => setRoute(option.value)}
              />
              <span>
                <strong>{option.label}</strong>
                <br />
                <span className="muted">
                  {keyMissing
                    ? `${option.label} needs a key — add one under “Draft with AI” on a recording's review screen; repair uses the same stored keys.`
                    : option.hint}
                </span>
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
          <p>{HOSTED_UPGRADE_HINT} Hosted repair works on a paired computer with the Solo plan.</p>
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
      {keyDisclosureNeeded && (
        <div className="card drafting-disclosure" aria-label="AI disclosure">
          <h2 className="section-title">Before your first draft with a key</h2>
          {disclosureCopy().map((line, index) => (
            <p key={index}>{line}</p>
          ))}
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={() => void ackDisclosure()} disabled={busy}>
              I understand — continue
            </button>
          </div>
        </div>
      )}

      <h2 className="section-title">Notes for the repair (optional)</h2>
      <textarea
        className="field-input drafting-notes"
        rows={3}
        aria-label="Notes for the repair"
        placeholder="Anything the AI should know, e.g. “the results table moved to the top of the page”"
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
      />

      <div className="actions">
        <button type="button" className="btn btn--primary" onClick={() => void startRepair(route ?? 'manual')} disabled={busy || route === null || hostedStartBlocked || disclosureBlocked}>
          Start repair
        </button>
        <button type="button" className="btn" onClick={() => void doItMyself()} disabled={busy || route === null || hostedStartBlocked || disclosureBlocked}>
          Do this step myself
        </button>
        <button type="button" className="btn btn--hold" onClick={() => void stopRun()} disabled={busy} title="End this run without repairing — it will not run again and is reported as stopped by you">
          Stop
        </button>
      </div>
      {route === null && <p className="muted">Choose a route to start.</p>}
    </section>
  )
}
