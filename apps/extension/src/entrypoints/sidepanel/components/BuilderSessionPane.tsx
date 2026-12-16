/**
 * The guided-builder SESSION renderer, shared by the build view and the
 * edit view (add-guided-builder tasks 4.1/4.2/4.4 + the session/protocol
 * contract): one hook owning the session state machinery, one component
 * rendering every status.
 *
 * `useBuilderSession` owns: the mount `builder-get-state`, the
 * `builder-event` push subscription, the 2 s backstop poll while a turn or
 * the replay is mid-flight, the apply-reply path (a failed reply renders
 * the CAP notice when the reply names one — errorKind/capScope/resetsAt —
 * else the plain error), the run wrapper, and the draft-ready hand-off
 * (fires once per stored version).
 *
 * `BuilderSessionPane` renders: the header (mode word — "Building" /
 * "Editing" — origin, route, goal when present, attempt counter, say,
 * money block), the FIRST-REQUEST privacy gate (the request's full text in
 * a monospace disclosure + Send; the session waits there until the send),
 * the proposal/confirm/effect/questions/pick/screenshot/value/standing
 * panes, the replay + draft-ready + limit panes (the draft's change note
 * renders on draft-ready), the honest error pane WITH the cap/trial/plan
 * view (which cap, when it resets, always the own-key route, the upgrade
 * link for plan-required), the "show what is sent" disclosure (the REAL
 * pending request text when the session exposes it, else the masked
 * pieces), and the "Request and cost" debug disclosure (task 6.1: totals +
 * the last request's outline size). The pick ENTRY hides in edit mode;
 * every other control is loop machinery both modes share.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { BuilderResultReply, BuilderSessionStatus, BuilderUsageReply } from '../../../lib/protocol'
import { NOTHING_FOUND_OPTIONS, SEVERAL_OPTIONS } from '../drafting-logic'
import { UPGRADE_LINK_LABEL, type PlanPanelState } from '../plan-logic'
import * as api from '../api'
import {
  DROP_INSTRUCTION_LABEL,
  FIRST_REQUEST_HEADING,
  FIRST_REQUEST_NOTE,
  MOVED_CONTINUE_LABEL,
  MOVED_GO_BACK_LABEL,
  NEXT_STEP_DO_LABEL,
  NEXT_STEP_END_REPEAT_LABEL,
  NEXT_STEP_FINISH_LABEL,
  NEXT_STEP_HEADING,
  NEXT_STEP_POINT_LABEL,
  NEXT_STEP_SENT_NOTE,
  NEXT_STEP_SUGGEST_GOAL_PROMPT,
  NEXT_STEP_SUGGEST_LABEL,
  OWN_KEY_OFFER_LINE,
  SENT_TEXT_NOTE,
  builderCounterLine,
  canKeepAnyway,
  builderPane,
  builderRouteLabel,
  builderWorking,
  CONDITION_OTHERS_LINE,
  QUESTION_CHOOSE_LABEL,
  QUESTION_OTHER_LABEL,
  QUESTION_OTHER_VALUE,
  REMOVE_LAST_STEP_LABEL,
  REMOVE_STEP_LABEL,
  TRY_REPEAT_LABEL,
  ADD_ROW_LABEL,
  TRY_RECOMMENDATION,
  LOOSE_GO_BACK_LABEL,
  LOOSE_CONTINUE_LABEL,
  REMOVE_YES_LABEL,
  REMOVE_NO_LABEL,
  removeQuestionLine,
  trialItemLine,
  trialSummary,
  ROW_NOTHING_WRITTEN_LINE,
  conditionRuleLine,
  conditionVerdictLine,
  pagesCardLine,
  rowColumnLines,
  specialCardOf,
  canDropInstruction,
  canApprove,
  canConfirm,
  capNoticeView,
  draftChangeNote,
  draftReadyLine,
  instructionLine,
  isEditMode,
  movedNotice,
  openRepeatLine,
  outlineEntryLine,
  pendingRequestText,
  pickedLine,
  proposalEachLine,
  proposalEffectLine,
  proposalExpectLine,
  proposalHeadline,
  proposalValueLine,
  narrowStandingAnswers,
  replayLine,
  sentDataLines,
  pickActionsFor,
  type PickActionView,
  pickedGroupChoiceView,
  suggestedValueName,
  similarAllLine,
  similarChoiceView,
  toCheckView,
  usageOutlineLine,
  usageTotalsLine,
  USAGE_SCOPE_NOTE,
} from '../builder-logic'
import { siteFromInput } from '../../../lib/siteInput'
import { sessionChangeNoteLine } from '../edit-logic'
import { StandingChoice } from './BuilderStartControls'

/** The panel's polling habit (App.tsx): 2 s, but only while a turn is in flight. */
const POLL_INTERVAL_MS = 2_000

export interface Feedback {
  kind: 'info' | 'error'
  text: string
  /** Optional upgrade link rendered under the text (the plan-required path). */
  href?: string
}

/* ------------------------------------------------------------------ */
/* The session controller (state machinery shared by both views)        */
/* ------------------------------------------------------------------ */

export interface BuilderSessionController {
  session: BuilderSessionStatus | null
  loadState: 'loading' | 'ready' | 'unavailable'
  notice: Feedback | null
  setNotice: (notice: Feedback | null) => void
  busy: boolean
  applyReply: (reply: BuilderResultReply | null) => void
  run: (action: () => Promise<BuilderResultReply | null>) => Promise<void>
  refresh: () => Promise<void>
  cancelSession: () => Promise<void>
}

export function useBuilderSession(onDraftReady: (workflowId: string, version: number) => void, plan: PlanPanelState | null | undefined): BuilderSessionController {
  const [session, setSession] = useState<BuilderSessionStatus | null>(null)
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'unavailable'>('loading')
  const [notice, setNotice] = useState<Feedback | null>(null)
  const [busy, setBusy] = useState(false)
  /** The draft version the approval screen was already opened for. */
  const handedOffRef = useRef<number | null>(null)
  const planRef = useRef(plan)
  planRef.current = plan

  const applyReply = useCallback((reply: BuilderResultReply | null): void => {
    if (reply === null) {
      setNotice({ kind: 'error', text: 'The background did not answer — the session state is unknown. Try again in a moment.' })
      return
    }
    setSession(reply.session)
    if (!reply.ok) {
      // A refusal that NAMES a cap (errorKind/capScope/resetsAt) renders
      // the WHICH-cap + reset + own-key line; the plan-required kind
      // carries the upgrade link.
      const cap = capNoticeView({ reply })
      if (cap !== null) {
        setNotice({
          kind: 'error',
          text: cap.resetLine !== null ? `${cap.line} ${cap.resetLine} ${OWN_KEY_OFFER_LINE}` : `${cap.line} ${OWN_KEY_OFFER_LINE}`,
          ...(cap.upgrade && planRef.current?.plansUrl ? { href: planRef.current.plansUrl } : {}),
        })
        return
      }
      setNotice({ kind: 'error', text: reply.error ?? 'The builder step did not succeed — try again.' })
      return
    }
    setNotice(null)
  }, [])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const reply = await api.builderGetState()
      if (cancelled) return
      if (reply === null) {
        // A STORE_THIN build (or an asleep worker) has no builder — the
        // honest line; the status poll recovers a merely-asleep worker.
        setLoadState('unavailable')
        return
      }
      setLoadState('ready')
      // A draft finished on an EARLIER visit is shown, not jumped to: the
      // user may have come to start something else.
      if (reply.session?.status === 'draft-ready') handedOffRef.current = reply.session.draft?.version ?? null
      applyReply(reply)
    })()
    return () => {
      cancelled = true
    }
  }, [applyReply])

  // The push: re-render from every builder-event, no polling needed.
  useEffect(
    () =>
      api.onBuilderEvent((next) => {
        setSession(next)
        setNotice(null)
      }),
    [],
  )

  // Backstop poll ONLY while a model turn, a step or the replay is
  // mid-flight (a missed push then self-heals within one interval).
  const status = session?.status ?? null
  useEffect(() => {
    if (status === null || !builderWorking(status)) return
    let cancelled = false
    const timer = setInterval(() => {
      void (async () => {
        const reply = await api.builderGetState()
        if (!cancelled && reply !== null) setSession(reply.session)
      })()
    }, POLL_INTERVAL_MS)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [status])

  const refresh = useCallback(async (): Promise<void> => {
    applyReply(await api.builderGetState())
  }, [applyReply])

  const run = useCallback(
    async (action: () => Promise<BuilderResultReply | null>): Promise<void> => {
      setBusy(true)
      setNotice(null)
      try {
        applyReply(await action())
      } finally {
        setBusy(false)
      }
    },
    [applyReply],
  )

  const cancelSession = useCallback(async (): Promise<void> => {
    setBusy(true)
    setNotice(null)
    try {
      const reply = await api.builderCancel()
      if (reply === null) {
        setNotice({ kind: 'error', text: 'The background did not answer — the session may still be running. Try again.' })
        return
      }
      setSession(reply.session)
      setNotice(reply.ok ? null : { kind: 'error', text: reply.error ?? 'The session could not be stopped.' })
    } finally {
      setBusy(false)
    }
  }, [])

  // The draft-ready hand-off fires exactly once per stored version, while
  // the user watches it finish (the existing approval screen takes over —
  // the diff leads there).
  useEffect(() => {
    if (session === null || session.status !== 'draft-ready') return
    const draft = session.draft
    if (draft === null || draft.replayPassed !== true) return
    if (handedOffRef.current === draft.version) return
    handedOffRef.current = draft.version
    onDraftReady(session.workflowId, draft.version)
  }, [session, onDraftReady])

  return { session, loadState, notice, setNotice, busy, applyReply, run, refresh, cancelSession }
}

/* ------------------------------------------------------------------ */
/* The session renderer                                                */
/* ------------------------------------------------------------------ */

/** Names a tab's site and asks Chrome for access to it, inside the click (user gesture). */
function SiteAccessForm({ initial, busy, onAllowed }: { initial: string; busy: boolean; onAllowed: (site: string) => Promise<void> }) {
  const [text, setText] = useState(initial)
  const site = siteFromInput(text)
  return (
    <div data-site-access>
      <label>
        The tab’s site (see its address bar)
        <input type="text" className="field-input" placeholder="stripe.com" value={text} onChange={(event) => setText(event.target.value)} />
      </label>
      <button
        type="button"
        className="btn btn--primary"
        data-allow-site
        disabled={busy || site === null}
        onClick={() => {
          if (site === null) return
          // The permission prompt FIRST, before any await.
          const access = api.requestBuilderSiteAccess(site)
          void access.then(() => onAllowed(site))
        }}
      >
        {site !== null ? `Allow ${site} and continue there` : 'Allow and continue there'}
      </button>
    </div>
  )
}

export interface BuilderSessionPaneProps {
  controller: BuilderSessionController
  /** Back to the status view (App refreshes). */
  onDone: () => void
  /** The draft-ready hand-off (the controller's hook also auto-fires it). */
  onDraftReady: (workflowId: string, version: number) => void
  /** The cached plan: the plan-required upgrade link. */
  plan?: PlanPanelState | null
}

export function BuilderSessionPane({ controller, onDone, onDraftReady, plan = null }: BuilderSessionPaneProps) {
  const { session, notice, busy, run, cancelSession } = controller
  const [answers, setAnswers] = useState<string[]>([])
  const [pickInstruction, setPickInstruction] = useState('')
  const [valueInput, setValueInput] = useState('')

  // Debug usage (task 6.1): fetched when the disclosure first opens. GAP:
  // BuilderSessionStatus carries no sessionId field, so the read is NOT
  // session-filtered — the totals cover every stored session on the device
  // (the disclosure says so).
  const [usage, setUsage] = useState<BuilderUsageReply | null>(null)
  const [usageError, setUsageError] = useState(false)
  const loadUsage = useCallback(async (): Promise<void> => {
    const reply = await api.builderGetUsage()
    if (reply === null) setUsageError(true)
    else {
      setUsage(reply)
      setUsageError(false)
    }
  }, [])

  // Fresh questions reset the answer boxes (the drafting view's habit).
  const questions = session?.questions
  useEffect(() => {
    const count = questions?.length ?? 0
    setAnswers((prev) => (prev.length === count ? prev : Array.from({ length: count }, () => '')))
  }, [questions])

  if (session === null) return null
  const pane = builderPane(session)
  const proposal = session.proposal
  const draft = session.draft
  const pendingText = pendingRequestText(session)
  const editMode = isEditMode(session)
  const topNotice =
    notice !== null && (
      <p className={`notice notice--${notice.kind === 'error' ? 'error' : 'ok'}`} role="status">
        {notice.text}
        {notice.href !== undefined && (
          <>
            {' '}
            <a href={notice.href} target="_blank" rel="noreferrer">
              {UPGRADE_LINK_LABEL}
            </a>
          </>
        )}
      </p>
    )

  return (
    <section className="builder" aria-label={`${editMode ? 'Editing' : 'Guided session'}: ${session.name}`}>
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back
      </button>
      <h1 className="approval-title">
        {editMode ? 'Edit' : session.name}{' '}
        <span className="muted">
          {editMode ? `“${session.name}” · ` : ''}
          {session.origin}
        </span>
      </h1>
      <p className="builder-goal muted">
        {session.goal !== '' ? `“${session.goal}” · ` : ''}
        {builderRouteLabel(session.provider)}
      </p>
      {instructionLine(session) !== null && pane !== 'next-step' && (
        <p className="builder-instruction muted" data-instruction-line>
          {instructionLine(session)}
        </p>
      )}
      <p className="drafting-counter">{builderCounterLine(session)}</p>
      {session.say !== '' && (
        <p className="builder-say" role="status">
          {session.say}
        </p>
      )}
      {session.moneyBlocked !== null && (
        <p className="notice notice--error" role="alert" data-money-blocked>
          {session.moneyBlocked}
        </p>
      )}
      {topNotice}

      {session.tabMove !== undefined && (
        <div className="card builder-proposal" data-tab-move>
          <h2 className="section-title">Continue in the tab you are looking at?</h2>
          <p>The session is on another tab. Allow this tab’s site and the session moves here.</p>
          <SiteAccessForm initial={session.tabMove.site} busy={busy} onAllowed={(site) => run(() => api.builderUseTab(site))} />
          <div className="actions">
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.builderPickStart(true))}>
              No — go back to the session’s tab
            </button>
          </div>
        </div>
      )}

      {pane === 'working' && <WorkingCard running={session.status === 'running'} />}

      {/* THE FIRST-REQUEST GATE (privacy spec: the first request's full
          text MUST be viewable before it is sent): the session waits in
          'first-request' until this pane's Send arrives. */}
      {pane === 'first-request' && (
        <div className="card builder-first-request" data-first-request>
          <h2 className="section-title">{FIRST_REQUEST_HEADING}</h2>
          <p className="muted">{FIRST_REQUEST_NOTE}</p>
          {pendingText !== null ? (
            <details className="drafting-sent" open data-first-request-text>
              <summary>Show the request</summary>
              <pre>{pendingText}</pre>
            </details>
          ) : (
            <p className="muted">The request text is not ready — you can send anyway or stop the session.</p>
          )}
          <div className="actions">
            <button type="button" className="btn btn--primary" data-send-request onClick={() => void run(api.builderSendRequest)} disabled={busy}>
              Send
            </button>
          </div>
        </div>
      )}

      {/* "What next?" (add-user-led-builder-steps): nothing runs and nothing
          is sent while the session waits here. */}
      {pane === 'next-step' && <NextStepPane session={session} busy={busy} editMode={editMode} run={run} />}

      {/* The proposal card (decision 2): the Approve button exists ONLY for
          a needs-approval proposal — an auto proposal never waits here.
          Reject (with optional words) is available BEFORE anything runs. */}
      {pane === 'approval' && proposal !== null && (
        <div className="card builder-proposal" data-proposal-card>
          <h2 className="section-title">{proposalHeadline(proposal)}</h2>
          <p>{proposalEffectLine(proposal)}</p>
          {proposalEachLine(proposal) !== null && <p className="notice">{proposalEachLine(proposal)}</p>}
          {outlineEntryLine(proposal.entry) !== null && (
            <p className="muted">
              Target: {outlineEntryLine(proposal.entry)} ({proposal.entry?.id})
            </p>
          )}
          {proposalValueLine(proposal) !== null && <p>{proposalValueLine(proposal)}</p>}
          {proposalExpectLine(proposal) !== null && <p className="muted">{proposalExpectLine(proposal)}</p>}
          {canApprove(proposal) && (
            <div className="actions" data-approve-actions>
              {proposal.siteUnknown === true ? (
                <SiteAccessForm initial={proposal.siteHint ?? ''} busy={busy} onAllowed={(site) => run(() => api.builderApproveStep(site))} />
              ) : proposal.leavesTo !== undefined ? (
                <button
                  type="button"
                  className="btn btn--primary"
                  data-allow-site
                  onClick={() => {
                    // The permission prompt FIRST, inside the click (user gesture).
                    const leavesTo = proposal.leavesTo as string
                    const access = api.requestBuilderSiteAccess(leavesTo)
                    void run(async () => {
                      await access
                      return api.builderApproveStep()
                    })
                  }}
                  disabled={busy}
                >
                  Allow {proposal.leavesTo} and open it
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    // A download step is only seen to work with Chrome's downloads access:
                    // the prompt comes FIRST, inside the click.
                    const access = proposal.kind === 'download' && session.needsDownloads === true ? api.requestDownloadsAccess() : Promise.resolve(true)
                    void run(async () => {
                      await access
                      return api.builderApproveStep()
                    })
                  }}
                  disabled={busy}
                >
                  {proposal.kind === 'download' ? 'Allow downloads and run this step' : 'Approve — run this step'}
                </button>
              )}
            </div>
          )}
          <RejectControl busy={busy} dataReject="pre-run" onReject={(words) => void run(() => api.builderRejectStep(words))} />
        </div>
      )}

      {pane === 'confirm' && (
        <ConfirmPane
          session={session}
          busy={busy}
          onConfirm={(each) => void run(() => api.builderConfirmStep(false, each))}
          onKeepAnyway={(each) => void run(() => api.builderConfirmStep(true, each))}
          onReject={(words) => void run(() => api.builderRejectStep(words))}
          run={run}
        />
      )}

      {pane === 'effect-question' && (
        <div className="card builder-effect" role="alert">
          <h2 className="section-title">This step made the page send data</h2>
          <p className="muted">{session.effectQuestionStep ?? 'The step'}</p>
          <p>Workflows here only read pages and save files. Did this step change anything on the site?</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => void run(() => api.builderAnswerEffect('changes'))} disabled={busy}>
              Yes — it changed something (drop the step)
            </button>
            <button type="button" className="btn btn--primary" onClick={() => void run(() => api.builderAnswerEffect('show-only'))} disabled={busy}>
              No — it only shows results (keep the step)
            </button>
          </div>
        </div>
      )}

      {pane === 'questions' && (
        <div className="card builder-questions">
          <h2 className="section-title">The AI asks</h2>
          <ol className="drafting-model-questions">
            {(session.questions ?? []).map((question, index) => (
              <li key={question.id}>
                <p>{question.question}</p>
                <QuestionField
                  question={question.question}
                  options={question.options}
                  value={answers[index] ?? ''}
                  onChange={(text) =>
                    setAnswers((prev) => {
                      const next = [...prev]
                      while (next.length <= index) next.push('')
                      next[index] = text
                      return next
                    })
                  }
                />
              </li>
            ))}
          </ol>
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy || (session.questions ?? []).every((question, index) => (answers[index] ?? '').trim() === '')}
              onClick={() =>
                void run(() =>
                  api.builderAnswerQuestions(
                    (session.questions ?? []).map((question, index) => ({ id: question.id, question: question.question, answer: (answers[index] ?? '').trim() })),
                  ),
                )
              }
            >
              Send answers
            </button>
          </div>
        </div>
      )}

      {/* "Let me show you": the entry sits under every BUILD pane (edit
          sessions keep the loop's own controls — the build-specific pick
          arming hides there); the pick pane itself offers the choice after
          a pick (decision 5). */}
      {pane === 'pick' ? (
        <div className="card builder-pick">
          <h2 className="section-title">Point at the element</h2>
          <p className="muted">
            Click an element in the page to point at it, then say what it means. To pick the larger area around an element, scroll up over it before clicking.
          </p>
          {session.picked !== null && (
            <p className="builder-picked" data-picked-line>
              {pickedLine(session.picked)}
            </p>
          )}
          <CaptionQuestion session={session} busy={busy} run={run} />
          <PickedGroupChoice session={session} busy={busy} run={run} />
          <PickedActions session={session} busy={busy} run={run} />
          <input
            type="text"
            className="field-input"
            aria-label="Instruction for the picked element (optional)"
            placeholder="Your own words (optional), e.g. “this row’s download button”"
            value={pickInstruction}
            onChange={(event) => setPickInstruction(event.target.value)}
          />
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy || session.picked === null} onClick={() => void run(() => api.builderPickChoice('do-this', pickInstruction))}>
              Do this here
            </button>
            <button type="button" className="btn" disabled={busy || session.picked === null} onClick={() => void run(() => api.builderPickChoice('context', pickInstruction))}>
              This is what I meant
            </button>
            {session.picked !== null && (
              <button type="button" className="btn" onClick={() => void run(() => api.builderPickStart())} disabled={busy}>
                Point again
              </button>
            )}
            <button type="button" className="btn btn--hold" onClick={() => void run(api.builderPickStop)} disabled={busy}>
              Stop pointing
            </button>
          </div>
        </div>
      ) : (
        pane !== 'first-request' &&
        pane !== 'next-step' &&
        !editMode && (
          <div className="actions builder-pick-entry">
            <button type="button" className="btn btn--small" onClick={() => void run(() => api.builderPickStart())} disabled={busy}>
              Let me show you (point at the page)
            </button>
          </div>
        )
      )}

      {pane === 'screenshot' && (
        <div className="card builder-screenshot" role="alert">
          <h2 className="section-title">The AI asks for a screenshot</h2>
          <p>{session.screenshotReason ?? 'It could not identify the target from the outline.'}</p>
          <p className="muted">Typed field areas are blanked before the picture is stored; the AI receives a text description of the masked image.</p>
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={() => void run(() => api.builderGrantScreenshot(true))} disabled={busy}>
              Allow the screenshot
            </button>
            <button type="button" className="btn" onClick={() => void run(() => api.builderGrantScreenshot(false))} disabled={busy}>
              Not now
            </button>
          </div>
        </div>
      )}

      {pane === 'value' && (
        <div className="card builder-value">
          <h2 className="section-title">A value is needed</h2>
          <p>
            The step writes into <strong>{session.pendingValueName ?? 'a field'}</strong>. Type the text it should enter — it stays on this device, and the
            workflow asks for it when it runs.
          </p>
          <input
            type="text"
            className="field-input"
            aria-label={`Value for ${session.pendingValueName ?? 'the field'}`}
            value={valueInput}
            onChange={(event) => setValueInput(event.target.value)}
          />
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy || valueInput.trim() === ''} onClick={() => void run(() => api.builderSetValue(valueInput.trim()))}>
              Use this value
            </button>
          </div>
        </div>
      )}

      {pane === 'standing-questions' && (
        <StandingPane
          answers={session.standingAnswers}
          busy={busy}
          onConfirm={(nothingFound, several) => {
            // The test run downloads for real: Chrome's prompt FIRST, inside
            // the click (no prompt when already allowed).
            const access = session.needsDownloads === true ? api.requestDownloadsAccess() : Promise.resolve(true)
            void access.then(() => run(() => api.builderStandingAnswers(nothingFound, several)))
          }}
        />
      )}

      {pane === 'replay' && draft !== null && (
        <p className="muted" role="status">
          Draft version {draft.version} — {replayLine(draft)}
        </p>
      )}

      {pane === 'replay-failed' && draft !== null && (
        <div className="card" data-replay-failed>
          <p className="notice notice--error" role="alert">
            The workflow is built, but its test run failed.
          </p>
          <p>{draft.replayError ?? 'No details were reported.'}</p>
          <div className="actions">
            <button
              type="button"
              className="btn btn--primary"
              disabled={busy}
              onClick={() => {
                // A refused downloads permission is one way to fail: ask again, inside the click.
                const access = session.needsDownloads === true ? api.requestDownloadsAccess() : Promise.resolve(true)
                void access.then(() => run(() => api.builderRetryReplay()))
              }}
            >
              Test again
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.builderFixReplay())}>
              Let the AI fix it
            </button>
          </div>
          <p className="muted">“Let the AI fix it” opens the start page, goes back to the step that failed and builds from there again.</p>
        </div>
      )}

      {pane === 'draft-ready' && draft !== null && (
        <div className="card builder-draft-ready" data-draft-ready>
          <p className="notice notice--ok" role="status">
            {draftReadyLine(draft)}
          </p>
          <p className="muted">{replayLine(draft)}</p>
          {/* The edit flow's change note renders beside the replay result —
              the approval screen leads with the diff afterwards. */}
          {draftChangeNote(draft) !== undefined && <p data-change-note>{sessionChangeNoteLine(draftChangeNote(draft))}</p>}
          <div className="actions">
            <button type="button" className="btn btn--primary" onClick={() => onDraftReady(session.workflowId, draft.version)}>
              Review and approve the draft
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void cancelSession()}>
              {editMode ? 'Request another change' : 'Start a new workflow'}
            </button>
          </div>
          <p className="muted">The draft is saved: you also find it in your workflows.</p>
        </div>
      )}

      {pane === 'limit' && (
        <div className="card builder-limit" data-limit>
          <p className="notice notice--error" role="alert">
            {session.error ?? 'The attempt limit is reached.'}
          </p>
          {draft !== null && (
            <>
              <p className="muted">Your latest draft (version {draft.version}) is saved.</p>
              <div className="actions">
                <button type="button" className="btn btn--primary" onClick={() => onDraftReady(session.workflowId, draft.version)}>
                  Review your draft
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {/* The honest error pane: a refusal that names a cap renders the
          WHICH-cap line, the reset time, the own-key offer and — for
          plan-required — the upgrade link; anything else stays the plain
          honest failure. */}
      {pane === 'error' && (
        <ErrorPane session={session} plan={plan} busy={busy} onRetry={() => void run(api.builderRetryTurn)} />
      )}

      {canDropInstruction(session) && (
        <div className="actions" data-drop-instruction>
          <button type="button" className="btn" disabled={busy} onClick={() => void run(api.builderDropInstruction)}>
            {DROP_INSTRUCTION_LABEL}
          </button>
        </div>
      )}

      {/* "Show what is sent": the REAL next request's text when the
          session exposes it (it refreshes automatically); else the masked
          pieces the session can send. */}
      {pane !== 'first-request' && (
        <details className="drafting-sent">
          <summary>Show what is sent</summary>
          {pendingText !== null ? (
            <>
              <p className="muted">The next request’s text, exactly as it will be sent:</p>
              <pre>{pendingText}</pre>
            </>
          ) : (
            <>
              <p className="muted">{SENT_TEXT_NOTE}</p>
              <ul className="builder-sent-list">
                {sentDataLines(session).map((line, index) => (
                  <li key={index}>{line}</li>
                ))}
              </ul>
            </>
          )}
        </details>
      )}

      {/* Task 6.1's debug view: counts only — totals over the stored
          calls and the last request's outline size. Hidden while the
          first-request gate holds (the gate stays minimal). */}
      {pane !== 'first-request' && (
        <details
          className="drafting-sent"
          data-usage
          onToggle={(event) => {
            if ((event.target as HTMLDetailsElement).open && usage === null && !usageError) void loadUsage()
          }}
        >
          <summary>Request and cost</summary>
          {usageError ? (
            <p className="notice notice--warn" role="note">
              The background did not answer — the totals could not be read.
            </p>
          ) : usage === null ? (
            <p className="muted">Reading the totals…</p>
          ) : (
            <>
              <p className="muted" data-usage-totals>
                {usageTotalsLine(usage.totals)}
              </p>
              {usageOutlineLine(usage.rows) !== null && <p className="muted">{usageOutlineLine(usage.rows)}</p>}
              <p className="muted">{USAGE_SCOPE_NOTE}</p>
            </>
          )}
        </details>
      )}

      {pane !== 'draft-ready' && (
        <div className="actions">
          <button type="button" className="btn btn--hold" onClick={() => void cancelSession()} disabled={busy}>
            Stop the session
          </button>
        </div>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* Sub-panes                                                           */
/* ------------------------------------------------------------------ */

/** The honest error pane with the cap/trial/plan view (contract item 3). */
function ErrorPane({ session, plan, busy, onRetry }: { session: BuilderSessionStatus; plan: PlanPanelState | null; busy: boolean; onRetry: () => void }) {
  const cap = capNoticeView({ session })
  if (cap === null) {
    return (
      <>
        <p className="notice notice--error" role="alert">
          {session.error ?? 'Something went wrong.'} The session is kept — “Try again” sends the request again.
        </p>
        <div className="actions">
          <button type="button" className="btn btn--primary" onClick={onRetry} disabled={busy}>
            Try again
          </button>
        </div>
      </>
    )
  }
  return (
    <div className="card builder-cap" data-cap-notice>
      <p className="notice notice--error" role="alert">
        {cap.line}
      </p>
      {cap.resetLine !== null && <p className="muted">{cap.resetLine}</p>}
      <p className="muted">{OWN_KEY_OFFER_LINE}</p>
      {cap.upgrade && plan?.plansUrl != null && (
        <div className="actions">
          <a className="btn btn--small" href={plan.plansUrl} target="_blank" rel="noreferrer">
            {UPGRADE_LINK_LABEL}
          </a>
        </div>
      )}
    </div>
  )
}

/**
 * The two standing questions, asked once at the end (add-user-led-builder-
 * steps). A new workflow has no answers yet and nothing is preselected;
 * a second test run and an edit keep the earlier answers preselected.
 */
function StandingPane({
  answers,
  busy,
  onConfirm,
}: {
  answers: { nothingFound: string; several: string } | null
  busy: boolean
  onConfirm: (nothingFound: import('@bwa/workflow-schema').NothingFoundAction, several: import('@bwa/workflow-schema').SeveralAction) => void
}) {
  type Nothing = import('@bwa/workflow-schema').NothingFoundAction
  type Several = import('@bwa/workflow-schema').SeveralAction
  const [chosen, setChosen] = useState<{ nothingFound: Nothing | null; several: Several | null }>(() => {
    const narrowed = answers === null ? null : narrowStandingAnswers(answers)
    return { nothingFound: narrowed?.nothingFound ?? null, several: narrowed?.several ?? null }
  })
  const ready = chosen.nothingFound !== null && chosen.several !== null
  return (
    <div className="card builder-standing" data-standing-questions>
      <h2 className="section-title">Two answers before the final test</h2>
      <p className="muted">These are saved with the workflow and used on every run. Pick one answer for each question.</p>
      <StandingChoice<Nothing>
        view={{ name: 'nothingFound', legend: 'What should happen when nothing is found on the page?', options: NOTHING_FOUND_OPTIONS }}
        chosen={chosen.nothingFound}
        onChoose={(value) => setChosen((prev) => ({ ...prev, nothingFound: value }))}
      />
      <StandingChoice<Several>
        view={{ name: 'several', legend: 'What should happen when several items match?', options: SEVERAL_OPTIONS }}
        chosen={chosen.several}
        onChoose={(value) => setChosen((prev) => ({ ...prev, several: value }))}
      />
      <div className="actions">
        <button
          type="button"
          className="btn btn--primary"
          data-confirm-standing
          disabled={busy || !ready}
          onClick={() => chosen.nothingFound !== null && chosen.several !== null && onConfirm(chosen.nothingFound, chosen.several)}
        >
          Confirm the answers
        </button>
      </div>
    </div>
  )
}

/**
 * "What next?": the confirmed steps, the open repeat, the moved-page notice,
 * the text box ("Do this"), "Let me show you", "Let AI suggest" (asks for a
 * missing goal first) and "That's everything". The typed text stays while a
 * notice asks about a moved page.
 */
function NextStepPane({
  session,
  busy,
  editMode,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  editMode: boolean
  run: (action: () => Promise<BuilderResultReply | null>) => Promise<void>
}) {
  const [text, setText] = useState('')
  const [goalText, setGoalText] = useState('')
  const [askGoal, setAskGoal] = useState(false)
  // Which action the moved-page notice is about (the typed text is kept either way).
  const [pending, setPending] = useState<'text' | 'suggest'>('text')
  // "Go back" on the loose-ends notice hides it until the list changes.
  const [looseHidden, setLooseHidden] = useState('')
  const [rowFile, setRowFile] = useState('items.csv')
  const [rowAddress, setRowAddress] = useState(true)
  const looseKey = (session.looseEnds ?? []).join('|')
  const moved = movedNotice(session)
  const repeatLine = openRepeatLine(session)
  const hasGoal = session.goal.trim() !== ''
  // The answer to the moved-page notice resends what was typed (or the suggestion).
  const send = (whenMoved?: 'go-back' | 'continue'): void => {
    setPending('text')
    void run(() => api.builderNextStep(text.trim(), whenMoved))
  }
  const suggest = (whenMoved?: 'go-back' | 'continue'): void => {
    setPending('suggest')
    void run(() => api.builderSuggestStep(hasGoal ? undefined : goalText.trim(), whenMoved))
  }
  const pendingSuggest = pending === 'suggest'
  return (
    <div className="card builder-next-step" data-next-step>
      <h2 className="section-title">{NEXT_STEP_HEADING}</h2>
      {session.steps.length > 0 ? (
        <ol className="builder-steps" data-confirmed-steps>
          {session.steps.map((line, index) => {
            const stepId = session.stepIds?.[index]
            return (
              <li key={index}>
                {line}
                {stepId !== undefined && (
                  <button type="button" className="btn btn--small btn--link" data-remove-step={stepId} aria-label={`${REMOVE_STEP_LABEL}: ${line}`} disabled={busy} onClick={() => void run(() => api.builderRemoveStep(stepId, 'ask'))}>
                    {REMOVE_STEP_LABEL}
                  </button>
                )}
              </li>
            )
          })}
        </ol>
      ) : (
        <p className="muted">No step is confirmed yet.</p>
      )}
      {session.removeQuestion != null && (
        <div className="notice notice--warn" role="group" aria-label="Remove steps" data-remove-question>
          <p>{removeQuestionLine(session.removeQuestion)}</p>
          <ul>
            {session.removeQuestion.steps.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void run(() => api.builderRemoveStep(session.removeQuestion?.stepId ?? '', 'yes'))}>
              {REMOVE_YES_LABEL}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.builderRemoveStep(session.removeQuestion?.stepId ?? '', 'no'))}>
              {REMOVE_NO_LABEL}
            </button>
          </div>
        </div>
      )}
      {repeatLine !== null && (
        <div data-open-repeat>
          <p className="notice">{repeatLine}</p>
          <p className="muted" data-try-recommendation>
            {TRY_RECOMMENDATION}
          </p>
          <div className="actions">
            <button type="button" className="btn" data-try-repeat disabled={busy} onClick={() => void run(api.builderTryRepeat)}>
              {TRY_REPEAT_LABEL}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => void run(api.builderEndRepeat)}>
              {NEXT_STEP_END_REPEAT_LABEL}
            </button>
          </div>
          {!session.steps.some((line) => line.startsWith('Save a row')) && (
            <div className="actions" data-add-row>
              <input type="text" className="field-input" aria-label="File name" value={rowFile} onChange={(event) => setRowFile(event.target.value)} />
              <label>
                <input type="checkbox" checked={rowAddress} onChange={(event) => setRowAddress(event.target.checked)} /> The address
              </label>
              <button type="button" className="btn btn--small" disabled={busy || rowFile.trim() === ''} onClick={() => void run(() => api.builderAddRow(rowFile.trim(), rowAddress))}>
                {ADD_ROW_LABEL}
              </button>
            </div>
          )}
          {session.trial != null && (
            <div data-trial>
              <p>{trialSummary(session.trial)}</p>
              <ul>
                {session.trial.items.map((item) => (
                  <li key={item.item}>{trialItemLine(item)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {session.steps.length > 0 && (
        <div className="actions">
          <button type="button" className="btn btn--small" data-remove-last-step disabled={busy} onClick={() => void run(api.builderRemoveLastStep)}>
            {REMOVE_LAST_STEP_LABEL}
          </button>
        </div>
      )}
      {session.notice !== null && (
        <p className="notice notice--warn" role="alert" data-next-step-notice>
          {session.notice}
        </p>
      )}
      {moved !== null && (
        <div className="notice notice--warn" role="alert" data-moved-notice>
          <p>{moved}</p>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => (pendingSuggest ? suggest('go-back') : send('go-back'))}>
              {MOVED_GO_BACK_LABEL}
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => (pendingSuggest ? suggest('continue') : send('continue'))}>
              {MOVED_CONTINUE_LABEL}
            </button>
          </div>
        </div>
      )}
      <textarea
        className="field-input"
        rows={3}
        aria-label="What should happen next?"
        placeholder="e.g. open Billing and download the latest invoice"
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <p className="muted">{NEXT_STEP_SENT_NOTE}</p>
      <div className="actions">
        <button type="button" className="btn btn--primary" data-do-this disabled={busy || text.trim() === '' || moved !== null} onClick={() => send()}>
          {NEXT_STEP_DO_LABEL}
        </button>
        {!editMode && (
          <button type="button" className="btn" disabled={busy} onClick={() => void run(() => api.builderPickStart())}>
            {NEXT_STEP_POINT_LABEL}
          </button>
        )}
        <button
          type="button"
          className="btn"
          data-suggest
          disabled={busy || moved !== null}
          onClick={() => {
            if (hasGoal) suggest()
            else setAskGoal(true)
          }}
        >
          {NEXT_STEP_SUGGEST_LABEL}
        </button>
        <button type="button" className="btn btn--primary" data-finish disabled={busy} onClick={() => void run(api.builderFinish)}>
          {NEXT_STEP_FINISH_LABEL}
        </button>
      </div>
      {session.looseEnds != null && session.looseEnds.length > 0 && looseHidden !== looseKey && (
        <div className="notice notice--warn" role="group" aria-label="Loose ends" data-loose-ends>
          <p>Before you finish:</p>
          <ul>
            {session.looseEnds.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => setLooseHidden(looseKey)}>
              {LOOSE_GO_BACK_LABEL}
            </button>
            <button type="button" className="btn" data-finish-anyway disabled={busy} onClick={() => void run(() => api.builderFinish(true))}>
              {LOOSE_CONTINUE_LABEL}
            </button>
          </div>
        </div>
      )}
      {askGoal && !hasGoal && (
        <div data-suggest-goal>
          <label>
            {NEXT_STEP_SUGGEST_GOAL_PROMPT}
            <input type="text" className="field-input" value={goalText} onChange={(event) => setGoalText(event.target.value)} />
          </label>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy || goalText.trim() === ''} onClick={() => suggest()}>
              {NEXT_STEP_SUGGEST_LABEL}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

/** The reject control (shared): the optional words field behind a click. */
function RejectControl({ busy, onReject, dataReject }: { busy: boolean; onReject: (words?: string) => void; dataReject: string }) {
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectWords, setRejectWords] = useState('')
  if (!rejectOpen) {
    return (
      <div className="actions">
        <button type="button" className="btn" data-reject={dataReject} onClick={() => setRejectOpen(true)} disabled={busy}>
          Reject this step
        </button>
      </div>
    )
  }
  return (
    <div className="builder-reject" data-reject-open={dataReject}>
      <input
        type="text"
        className="field-input"
        aria-label="Why is this step wrong (optional)"
        placeholder="Your own words (optional), e.g. “the wrong column”"
        value={rejectWords}
        onChange={(event) => setRejectWords(event.target.value)}
      />
      <div className="actions">
        <button type="button" className="btn btn--hold" data-confirm-reject onClick={() => onReject(rejectWords.trim() !== '' ? rejectWords.trim() : undefined)} disabled={busy}>
          Reject
        </button>
        <button
          type="button"
          className="btn"
          onClick={() => {
            setRejectOpen(false)
            setRejectWords('')
          }}
          disabled={busy}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

/** The confirm pane: the check line first, THEN the decision (decision 3). */
/**
 * One answer. A question with options is a select with "Choose…" first and
 * "Another answer…" last (which opens a text box); a plain question keeps
 * its text box.
 */
function QuestionField({ question, options, value, onChange }: { question: string; options: string[] | undefined; value: string; onChange: (text: string) => void }) {
  const [other, setOther] = useState(false)
  const label = `Answer to: ${question}`
  if (options === undefined || options.length === 0) {
    return <textarea className="field-input" rows={2} aria-label={label} placeholder="Your answer" value={value} onChange={(event) => onChange(event.target.value)} />
  }
  const selected = other ? QUESTION_OTHER_VALUE : options.includes(value) ? value : ''
  return (
    <>
      <select
        className="field-input"
        aria-label={label}
        value={selected}
        onChange={(event) => {
          const choice = event.target.value
          if (choice === QUESTION_OTHER_VALUE) {
            setOther(true)
            onChange('')
          } else {
            setOther(false)
            onChange(choice)
          }
        }}
      >
        <option value="">{QUESTION_CHOOSE_LABEL}</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
        <option value={QUESTION_OTHER_VALUE}>{QUESTION_OTHER_LABEL}</option>
      </select>
      {other && (
        <textarea className="field-input" rows={2} aria-label={`Another answer to: ${question}`} placeholder="Your answer" value={value} onChange={(event) => onChange(event.target.value)} />
      )}
    </>
  )
}

/** The body of the confirm card for a condition, a row or result pages. */
/**
 * The choice while pointing (add-point-first-building 3.4): the element alone
 * or every similar one, with their number; when the element stands alone, a
 * way to point at a second example. The page shows the outlines.
 */
function PickedGroupChoice({
  session,
  busy,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  run: (action: () => Promise<BuilderResultReply | null>) => Promise<void>
}) {
  if (session.picked === null) return null
  const view = pickedGroupChoiceView(session.pickedGroup)
  if (view === null) {
    return (
      <div className="builder-group" data-group-choice>
        <p className="muted" role="status">
          No similar elements were found. If you meant a list, point at one more like this one.
        </p>
        <div className="actions">
          <button type="button" className="btn btn--small" disabled={busy} onClick={() => void run(() => api.builderPickGroup('all'))}>
            Select more like this
          </button>
        </div>
        {session.notice !== null && <p className="notice" role="status">{session.notice}</p>}
      </div>
    )
  }
  return (
    <fieldset className="drafting-standing builder-group" data-group-choice>
      <legend>This element has others like it on the page.</legend>
      <label className="radio-row">
        <input type="radio" name="builder-group" checked={!view.chosen} disabled={busy} onChange={() => void run(() => api.builderPickGroup('only'))} />
        <span>{view.onlyLabel}</span>
      </label>
      <label className="radio-row">
        <input type="radio" name="builder-group" checked={view.chosen} disabled={busy || !view.choosable} onChange={() => void run(() => api.builderPickGroup('all'))} />
        <span>{view.allLabel}</span>
      </label>
      {view.chosen && (
        <p className="muted" role="status">
          Click an element in the page to add it, or one in the group to take it out.
        </p>
      )}
      {view.blockedNote !== null && <p className="notice">{view.blockedNote}</p>}
      {view.clickNote !== null && (
        <p className="notice" role="status" data-group-click-note>
          {view.clickNote}
        </p>
      )}
    </fieldset>
  )
}

/**
 * What fits the picked element (add-point-first-building 4.2): the step is made
 * on the device and goes through the same approval and checks as the AI's.
 */
function PickedActions({
  session,
  busy,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  run: (action: () => Promise<BuilderResultReply | null>) => Promise<void>
}) {
  const [mode, setMode] = useState<'read' | 'read-rows' | 'condition' | null>(null)
  const [name, setName] = useState('')
  const [text, setText] = useState('')
  const [is, setIs] = useState<'contains' | 'not_contains'>('contains')
  const picked = session.picked
  const actions = pickActionsFor(picked, session.openRepeat !== null, session.pickedGroup?.count ?? 0)
  const suggested = suggestedValueName(session.pickedCaption)
  useEffect(() => {
    setMode(null)
    setName(suggested)
    setText('')
  }, [picked?.id, suggested])
  if (picked === null) return null
  if (actions.length === 0) {
    return (
      <p className="muted" data-pick-actions>
        Nothing can be done with this one by itself. Describe what to do below.
      </p>
    )
  }
  const choose = (kind: PickActionView['kind']): void => {
    if (kind === 'read' || kind === 'read-rows' || kind === 'condition') setMode(kind)
    else void run(() => api.builderPickAction(kind))
  }
  return (
    <div className="builder-actions" data-pick-actions>
      <p className="muted">Or let the extension do it, with no AI request:</p>
      <div className="actions">
        {actions.map((action) => (
          <button key={action.kind} type="button" className="btn btn--small" disabled={busy} aria-pressed={mode === action.kind} onClick={() => choose(action.kind)}>
            {action.label}
          </button>
        ))}
      </div>
      {(mode === 'read' || mode === 'read-rows') && (
        <div className="actions">
          <input type="text" className="field-input" aria-label="Name of the value" placeholder="Name, e.g. price" value={name} onChange={(event) => setName(event.target.value)} />
          <button type="button" className="btn btn--primary btn--small" disabled={busy || name.trim() === ''} onClick={() => void run(() => api.builderPickAction(mode, { name }))}>
            Read it
          </button>
        </div>
      )}
      {mode === 'condition' && (
        <div className="actions">
          <select className="field-input" aria-label="Condition" value={is} onChange={(event) => setIs(event.target.value === 'not_contains' ? 'not_contains' : 'contains')}>
            <option value="contains">contains</option>
            <option value="not_contains">does not contain</option>
          </select>
          <input type="text" className="field-input" aria-label="Text the value is compared with" value={text} onChange={(event) => setText(event.target.value)} />
          <button type="button" className="btn btn--primary btn--small" disabled={busy || text.trim() === ''} onClick={() => void run(() => api.builderPickAction('condition', { text, is }))}>
            Add the condition
          </button>
        </div>
      )}
    </div>
  )
}

/**
 * Words and picked element disagree (add-point-first-building 5.1): the words
 * name one caption, the element sits under another. The values are shown here
 * only; they are not sent anywhere.
 */
function CaptionQuestion({
  session,
  busy,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  run: (action: () => Promise<BuilderResultReply | null>) => Promise<void>
}) {
  const question = session.captionQuestion
  if (question === undefined || question === null) return null
  const answer = async (caption: string): Promise<BuilderResultReply | null> => {
    const reply = await api.builderPickCaption(caption)
    return reply?.ok === true ? api.builderPickChoice(question.choice, question.instruction, question.whenMoved) : reply
  }
  return (
    <div className="card builder-caption-question" role="group" aria-label="Which one do you mean?" data-caption-question>
      <p>
        <strong>Which one do you mean?</strong> Your words and the element you pointed at do not name the same field.
      </p>
      <div className="actions">
        {question.options.map((option) => (
          <button key={option.caption} type="button" className="btn" disabled={busy} onClick={() => void run(() => answer(option.caption))}>
            {option.caption}: {option.value}
          </button>
        ))}
      </div>
    </div>
  )
}

function SpecialCardBody({ session, kind, busy, run }: { session: BuilderSessionStatus; kind: 'condition' | 'row' | 'pages'; busy: boolean; run: (action: () => Promise<BuilderResultReply | null>) => Promise<void> }) {
  const proposal = session.proposal
  const [text, setText] = useState(proposal?.condition?.text ?? '')
  if (proposal === null) return null
  if (kind === 'condition' && proposal.condition !== undefined) {
    const changed = text.trim() !== '' && text.trim() !== proposal.condition.text
    return (
      <div data-condition-card>
        <p>{conditionRuleLine(proposal.condition)}</p>
        <p className={session.stepResult?.conditionMatched === true ? 'notice notice--ok' : 'notice notice--warn'} data-condition-verdict>
          {conditionVerdictLine(session.stepResult?.conditionMatched)}
        </p>
        <label>
          The text the value should hold
          <input type="text" className="field-input" aria-label="Condition text" value={text} onChange={(event) => setText(event.target.value)} />
        </label>
        <div className="actions">
          <button type="button" className="btn" data-condition-apply disabled={busy || !changed} onClick={() => void run(() => api.builderEditCondition(text.trim()))}>
            Use this text
          </button>
        </div>
        <p className="muted">{CONDITION_OTHERS_LINE}</p>
      </div>
    )
  }
  if (kind === 'row' && proposal.row !== undefined) {
    return (
      <div data-row-card>
        <p>
          One row for each item, added to <strong>{proposal.row.file}</strong>:
        </p>
        <ul>
          {rowColumnLines(proposal.row).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p className="muted">{ROW_NOTHING_WRITTEN_LINE}</p>
      </div>
    )
  }
  if (kind === 'pages' && proposal.pages !== undefined) {
    return (
      <p data-pages-card>
        {pagesCardLine(proposal.pages)} {proposal.pages.by === 'number' ? 'It uses the numbers of the pager.' : 'It uses the “next” link.'}
      </p>
    )
  }
  return null
}

function ConfirmPane({
  session,
  busy,
  onConfirm,
  onKeepAnyway,
  onReject,
  run,
}: {
  session: BuilderSessionStatus
  busy: boolean
  onConfirm: (each: boolean | undefined) => void
  onKeepAnyway: (each: boolean | undefined) => void
  onReject: (words?: string) => void
  run: (action: () => Promise<BuilderResultReply | null>) => Promise<void>
}) {
  const special = specialCardOf(session)
  const similar = similarChoiceView(session.proposal)
  // The AI's understanding of the instruction is the preselection.
  const [all, setAll] = useState(similar?.preselectedAll === true)
  const eachChoice = similar === null ? undefined : all
  const check = toCheckView(session.stepResult)
  if (check === null || session.stepResult === null) return null
  const confirmable = canConfirm(session.stepResult)
  const keepable = !confirmable && canKeepAnyway(session.stepResult)
  return (
    <div className="card builder-confirm" data-confirm-card data-confirmable={confirmable ? 'true' : 'false'}>
      <h2 className="section-title">{special === null ? `Step ${session.stepResult.step} ran` : `Step ${session.stepResult.step}`}</h2>
      {special === null && <p className="builder-check-line">{check.resultLine}</p>}
      {special !== null && <SpecialCardBody session={session} kind={special} busy={busy} run={run} />}
      {similar !== null && session.proposal?.similar !== undefined && (
        <fieldset className="drafting-standing" data-similar-choice>
          <legend>This is one of several similar items.</legend>
          <label className="drafting-option">
            <input type="radio" name="builder-similar" checked={!all} onChange={() => setAll(false)} />
            <span>{similar.onlyLabel}</span>
          </label>
          <label className="drafting-option">
            <input type="radio" name="builder-similar" checked={all} onChange={() => setAll(true)} />
            <span>{similar.allLabel}</span>
          </label>
          {all && <p className="notice">{similarAllLine(session.proposal.similar)}</p>}
        </fieldset>
      )}
      <ul className="builder-checks" hidden={special !== null}>
        {check.chips.map((chip) => (
          <li key={chip.label} className={chip.passed ? 'builder-check builder-check--pass' : 'builder-check builder-check--fail'}>
            {chip.passed ? '✓' : '✗'} {chip.label}
          </li>
        ))}
      </ul>
      {check.notes.length > 0 && (
        <div role="alert" data-check-failed>
          {check.notes.map((note, index) => (
            <p key={index} className="notice notice--warn">
              {note}
            </p>
          ))}
        </div>
      )}
      {keepable && (
        <p className="muted">The automatic check did not find the expected result. If the page shows what you wanted, keep the step anyway — the AI learns its expectation was wrong.</p>
      )}
      {!confirmable && !keepable && (
        <p className="muted">A check failed — this step cannot be confirmed. Reject it (with words, if you like) and the AI tries again.</p>
      )}
      <div className="actions">
        {confirmable && (
          <button type="button" className="btn btn--primary" onClick={() => onConfirm(eachChoice)} disabled={busy}>
            Confirm — keep this step
          </button>
        )}
        {keepable && (
          <button type="button" className="btn btn--primary" data-keep-anyway onClick={() => onKeepAnyway(eachChoice)} disabled={busy}>
            It worked — keep this step anyway
          </button>
        )}
      </div>
      <RejectControl busy={busy} dataReject="post-run" onReject={onReject} />
    </div>
  )
}

/**
 * The busy state, made hard to miss: the user must WAIT here — clicking on
 * the page while the AI picks the next step (or while a step runs) changes
 * the page under it. Spinner + bold line + what not to do + elapsed time
 * (so a slow answer still looks alive).
 */
function WorkingCard({ running }: { running: boolean }) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    setSeconds(0)
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000)
    return () => clearInterval(timer)
  }, [running])
  return (
    <div className="card builder-working" role="status" aria-live="polite" data-working>
      <span className="builder-working__spinner" aria-hidden="true" />
      <div>
        <p className="builder-working__title">{running ? 'Running the step on the page…' : 'The AI is working on the next step…'}</p>
        <p className="builder-working__note">
          Please wait — don’t click on the page or close this panel.{seconds >= 3 ? ` (${seconds} s)` : ''}
        </p>
      </div>
    </div>
  )
}
