/**
 * Recording review screen (tasks 2.6, 2.8, 2.9, 3.1, 3.2, 3.3, 4.3 —
 * opened from a recordings row, like the approval screen from a version).
 * One plain-language sentence per recorded step (recorder/plainLanguage.ts)
 * plus the per-step controls:
 *
 * - typed note (task 2.6): saved on blur via `recorder-update-step`;
 * - mark-as-input (task 2.8): for masked values — a placeholder name + type
 *   go through PURE validation (recorder/review.ts: identifierPattern,
 *   money-locked refusal) before `markInput` is sent; clearing un-marks;
 * - effect question (task 3.1): only for data-sent steps without an answer
 *   and never on money-locked steps, which show the money notice instead
 *   (task 3.3); answered steps show their answer (task 3.2);
 * - screenshot consent (task 2.9): ONLY when the structure is ambiguous
 *   (every candidate matched ≠ 1 element) and nothing was captured yet;
 * - Create draft (task 4.3): refusal + validation errors render inline
 *   (money steps tell the user version 1 cannot repeat the action).
 *
 * The recording loads via `recorder-get`; every successful edit re-reads
 * it, so what's on screen is what's stored. No alert(); inline notices.
 */

import { useCallback, useEffect, useState } from 'react'
import { INPUT_TYPES, type InputType, type RecordingDocument, type RecordingStep } from '@bwa/workflow-schema'
import {
  effectQuestionFor,
  MONEY_LOCK_NOTICE,
  SCREENSHOT_CAPTURED,
  SCREENSHOT_PROMPT,
  effectByStepFromRecording,
  isMaskedValue,
  needsEffectAnswer,
  needsScreenshot,
  validateMarkInput,
  type EffectByStep,
} from '../../../recorder/review'
import { isGuidedRecording } from '../../../builder/log'
import { stepSentence } from '../../../recorder/plainLanguage'
import { onboardingCopy } from '../../../onboarding/copy'
import { isWriteRefusal } from '../../../onboarding/write-refusal'
import * as api from '../api'

export interface RecordingReviewProps {
  workflowId: string
  /** Back to the status view (App refreshes so hasDraft flips). */
  onDone: () => void
  /** Called after a successful mutation that other views reflect (draft created). */
  onChanged?: () => void
  /**
   * Task 3.2: called after a successful Create draft, with the created
   * version and the recording's effect map — App opens the approval screen
   * for the draft with the effect annotations in place.
   */
  onDraftCreated?: (workflowId: string, version: number, effectByStep: EffectByStep) => void
  /**
   * add-own-ai-drafting (panel half): opens the drafting view for this
   * recording — the entry point for drafting with the user's own AI.
   */
  onDraftWithAi?: (workflowId: string) => void
  /**
   * add-onboarding (task 2.4): opens the guide focused on the "what
   * version 1 can do" card — rendered ONLY next to a write refusal (the
   * Draft refused notice and the money-lock notice, isWriteRefusal
   * guards). Optional so existing test renders stay valid.
   */
  onOpenWhatVersion1CanDo?: () => void
}

interface StepFeedback {
  kind: 'info' | 'error'
  text: string
}

export function RecordingReview({ workflowId, onDone, onChanged, onDraftCreated, onDraftWithAi, onOpenWhatVersion1CanDo }: RecordingReviewProps) {
  const [recording, setRecording] = useState<RecordingDocument | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [draftFeedback, setDraftFeedback] = useState<StepFeedback | null>(null)
  const [stepFeedback, setStepFeedback] = useState<Record<string, StepFeedback>>({})

  const load = useCallback(async (): Promise<void> => {
    const reply = await api.getRecording(workflowId)
    if (reply === null) {
      setLoadError('The background did not answer — the recording could not be loaded.')
      return
    }
    if (!reply.found || reply.recording === null) {
      setLoadError(`No recording exists for workflow "${workflowId}".`)
      return
    }
    const loaded = reply.recording
    setLoadError(null)
    setRecording(loaded)
    // Prefill the draft name once; a name the user typed survives re-reads.
    setDraftName((prev) => (prev === '' ? loaded.name : prev))
  }, [workflowId])

  useEffect(() => {
    void load()
  }, [load])

  if (loadError !== null) {
    return (
      <section className="review" aria-label="Recording review">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <p className="notice notice--error" role="alert">
          {loadError}
        </p>
      </section>
    )
  }
  if (recording === null) {
    return (
      <section className="review" aria-label="Recording review">
        <p className="muted">Loading the recording…</p>
      </section>
    )
  }

  const applyUpdate = async (stepId: string, update: Parameters<typeof api.updateRecorderStep>[2], okText: string): Promise<void> => {
    setBusy(true)
    try {
      const reply = await api.updateRecorderStep(workflowId, stepId, update)
      if (reply === null || !reply.ok) {
        setStepFeedback((prev) => ({
          ...prev,
          [stepId]: { kind: 'error', text: reply?.error ?? 'The background did not answer the edit — it was not saved.' },
        }))
        return
      }
      setStepFeedback((prev) => ({ ...prev, [stepId]: { kind: 'info', text: okText } }))
      await load()
    } finally {
      setBusy(false)
    }
  }

  const requestScreenshot = async (stepId: string): Promise<void> => {
    setBusy(true)
    try {
      const reply = await api.requestRecorderScreenshot(workflowId, stepId)
      if (reply === null || !reply.ok) {
        setStepFeedback((prev) => ({
          ...prev,
          [stepId]: { kind: 'error', text: reply?.error ?? 'The screenshot could not be captured.' },
        }))
        return
      }
      await load()
    } finally {
      setBusy(false)
    }
  }

  const createDraft = async (): Promise<void> => {
    setBusy(true)
    setDraftFeedback(null)
    try {
      const reply = await api.createRecorderDraft(workflowId, draftName.trim() === '' ? undefined : draftName.trim())
      if (reply === null) {
        setDraftFeedback({ kind: 'error', text: 'The background did not answer the draft creation.' })
        return
      }
      if (!reply.ok) {
        const problems = reply.errors ?? []
        setDraftFeedback({
          kind: 'error',
          text: problems.length === 0 ? 'The draft was refused.' : `Draft refused: ${problems.join(' · ')}`,
        })
        return
      }
      setDraftFeedback({ kind: 'info', text: 'Draft version created — review it on the Workflows tab.' })
      onChanged?.()
      // Task 3.2: straight to the approval screen for the new draft, with
      // the recording's effect map so its step list annotates the answers.
      if (recording !== null) {
        onDraftCreated?.(reply.workflowId ?? workflowId, reply.version ?? 1, effectByStepFromRecording(recording))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="review" aria-label={`Review recording ${recording.name}`}>
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back
      </button>

      <h1 className="approval-title">
        Review “{recording.name}” <span className="muted">recording</span>
      </h1>
      <p className="muted">
        Captured on {recording.domains.join(', ')} · {recording.steps.length}{' '}
        {recording.steps.length === 1 ? 'step' : 'steps'}
      </p>
      {recording.signInSuspended === true && (
        <p>
          <span className="chip chip--signin" title="Recording paused while you signed in; nothing typed on login pages is stored">sign-in suspended</span>{' '}
          <span className="muted">The sign-in pages left no step and no value; the draft will start with the signed-in check.</span>
        </p>
      )}

      <h2 className="section-title">What was recorded</h2>
      <ol className="steps review-steps">
        {recording.steps.map((step) => (
          <ReviewStep
            key={step.id}
            step={step}
            declaredInputType={
              step.capture.valueInput !== undefined ? recording.inputs[step.capture.valueInput]?.type : undefined
            }
            busy={busy}
            feedback={stepFeedback[step.id] ?? null}
            onOpenWhatVersion1CanDo={onOpenWhatVersion1CanDo}
            onSaveNote={(note) => void applyUpdate(step.id, { note }, 'Note saved.')}
            onAnswerEffect={(answer) => void applyUpdate(step.id, { effectAnswer: answer }, 'Answer saved.')}
            onMarkInput={(name, type) => void applyUpdate(step.id, { markInput: { name, type } }, 'Value marked as an input.')}
            onUnmarkInput={() => void applyUpdate(step.id, { markInput: null }, 'The value is no longer marked as an input.')}
            onScreenshot={() => void requestScreenshot(step.id)}
          />
        ))}
      </ol>

      {isGuidedRecording(recording) ? (
        // The guided builder makes the workflow itself; a draft from here would skip its checks.
        <div className="actions">
          <button type="button" className="btn" onClick={onDone}>
            Back
          </button>
        </div>
      ) : (
        <>
          <h2 className="section-title">Create the draft</h2>
          <div className="review-draft card">
            <input
              type="text"
              className="field-input"
              placeholder="Workflow name"
              aria-label="Draft workflow name"
              value={draftName}
              onChange={(event) => setDraftName(event.target.value)}
            />
            <div className="actions">
              <button type="button" className="btn btn--primary" onClick={() => void createDraft()} disabled={busy}>
                Create draft
              </button>
              {onDraftWithAi !== undefined && (
                <button type="button" className="btn" onClick={() => onDraftWithAi(workflowId)} disabled={busy}>
                  Draft with AI…
                </button>
              )}
              <button type="button" className="btn" onClick={onDone}>
                Back
              </button>
            </div>
            <p className="muted">
              The draft replays with the values captured here; values you marked as inputs become the workflow's inputs.
              Money-moving actions cannot be included — version 1 cannot repeat them.
            </p>
          </div>
        </>
      )}
      {draftFeedback !== null && (
        <p className={`notice notice--${draftFeedback.kind === 'error' ? 'error' : 'ok'}`} role="status">
          {draftFeedback.text}
          {/* add-onboarding (task 2.4): a WRITE refusal (captured write,
              "changes" answer, money lock, unanswered question) links the
              guide's "what version 1 can do" card. */}
          {onOpenWhatVersion1CanDo !== undefined && isWriteRefusal(draftFeedback.text) && (
            <>
              {' '}
              <button type="button" className="btn btn--link" onClick={onOpenWhatVersion1CanDo}>
                {onboardingCopy.whatVersion1CanDo.title}
              </button>
            </>
          )}
        </p>
      )}
    </section>
  )
}

/* ------------------------------------------------------------------ */
/* One review step                                                     */
/* ------------------------------------------------------------------ */

interface ReviewStepProps {
  step: RecordingStep
  /** The declared input's type when this step's value is already a marked input (prefills the select). */
  declaredInputType: InputType | undefined
  busy: boolean
  feedback: StepFeedback | null
  /** add-onboarding (task 2.4): opens the guide on "what version 1 can do" (money-lock notice link). */
  onOpenWhatVersion1CanDo?: () => void
  onSaveNote: (note: string) => void
  onAnswerEffect: (answer: 'changes' | 'show-only') => void
  onMarkInput: (name: string, type: InputType) => void
  onUnmarkInput: () => void
  onScreenshot: () => void
}

function ReviewStep({ step, declaredInputType, busy, feedback, onOpenWhatVersion1CanDo, onSaveNote, onAnswerEffect, onMarkInput, onUnmarkInput, onScreenshot }: ReviewStepProps) {
  const capture = step.capture
  const [note, setNote] = useState(capture.note ?? '')
  const [markName, setMarkName] = useState(capture.valueInput ?? '')
  const [markType, setMarkType] = useState<InputType>(declaredInputType ?? 'text')
  const [markError, setMarkError] = useState<string | null>(null)

  const masked = step.type === 'type' || step.type === 'select' || step.type === 'check' ? isMaskedValue(step.value) : false
  const moneyLocked = capture.moneyLocked === true

  const saveMarkInput = (): void => {
    setMarkError(null)
    if (markName.trim() === '') {
      onUnmarkInput()
      return
    }
    // PURE validation BEFORE the message goes out (identifierPattern, type,
    // money-locked refusal — recorder/review.ts).
    const check = validateMarkInput(step, markName.trim(), markType)
    if (!check.ok) {
      setMarkError(check.error)
      return
    }
    onMarkInput(markName.trim(), markType)
  }

  return (
    <li className="review-step">
      <span className="muted review-step-id">{step.id}</span> {stepSentence(step)}
      {capture.dataSent === true && !moneyLocked && (
        <p className="muted">The page sent data while this action happened.</p>
      )}

      {/* Effect question (task 3.1) / answer (3.2) / money notice (3.3). */}
      {moneyLocked ? (
        <p className="notice notice--error" role="note">
          {MONEY_LOCK_NOTICE}
          {/* add-onboarding (task 2.4): the money lock IS a write refusal —
              version 1 cannot repeat the action — so it links the guide's
              "what version 1 can do" card. */}
          {onOpenWhatVersion1CanDo !== undefined && isWriteRefusal(MONEY_LOCK_NOTICE) && (
            <>
              {' '}
              <button type="button" className="btn btn--link" onClick={onOpenWhatVersion1CanDo}>
                {onboardingCopy.whatVersion1CanDo.title}
              </button>
            </>
          )}
        </p>
      ) : needsEffectAnswer(step) ? (
        <div className="review-question">
          <p>{effectQuestionFor(step)}</p>
          <div className="row-actions">
            <button type="button" className="btn btn--small" onClick={() => onAnswerEffect('changes')} disabled={busy}>
              It changes something
            </button>
            <button type="button" className="btn btn--small" onClick={() => onAnswerEffect('show-only')} disabled={busy}>
              Only shows results
            </button>
          </div>
        </div>
      ) : capture.effectAnswer !== undefined ? (
        <p className="review-answer">{step.capture.effectAnswer === 'changes' ? 'You said: changes something.' : 'You said: only shows results.'}</p>
      ) : null}

      {/* Typed note (task 2.6): saved on blur. */}
      <input
        type="text"
        className="field-input"
        placeholder="Add a note for this step (saved when you click away)"
        aria-label={`Note for step ${step.id}`}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        onBlur={() => {
          if (note !== (capture.note ?? '')) onSaveNote(note)
        }}
      />

      {/* Mark-as-input (task 2.8) — masked values only; FORBIDDEN on money steps. */}
      {moneyLocked ? null : masked ? (
        <div className="review-mark">
          {capture.valueInput !== undefined ? (
            <p className="muted">
              Marked as input <code>{capture.valueInput}</code>. Edit the name or type, or clear the field to un-mark.
            </p>
          ) : (
            <p className="muted">This value is masked. Mark it as changing between runs (a named input):</p>
          )}
          <div className="review-mark-controls">
            <input
              type="text"
              className="field-input"
              placeholder="Input name, e.g. month_1"
              aria-label={`Input name for step ${step.id}`}
              value={markName}
              onChange={(event) => setMarkName(event.target.value)}
            />
            <select
              className="field-input"
              aria-label={`Input type for step ${step.id}`}
              value={markType}
              onChange={(event) => setMarkType(event.target.value as InputType)}
            >
              {INPUT_TYPES.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
            <button type="button" className="btn btn--small" onClick={saveMarkInput} disabled={busy}>
              {capture.valueInput !== undefined ? 'Save input' : 'Mark as input'}
            </button>
          </div>
          {markError !== null && (
            <p className="notice notice--error" role="alert">
              {markError}
            </p>
          )}
        </div>
      ) : null}

      {/* Screenshot consent (task 2.9): only when the structure is ambiguous. */}
      {needsScreenshot(step) ? (
        <div className="review-screenshot">
          <p className="muted">{SCREENSHOT_PROMPT}</p>
          <button type="button" className="btn btn--small" onClick={onScreenshot} disabled={busy}>
            Capture masked screenshot
          </button>
        </div>
      ) : capture.screenshot !== undefined ? (
        <p className="muted">{SCREENSHOT_CAPTURED}</p>
      ) : null}

      {feedback !== null && (
        <p className={`notice notice--${feedback.kind === 'error' ? 'error' : 'ok'}`} role="status">
          {feedback.text}
        </p>
      )}
    </li>
  )
}
