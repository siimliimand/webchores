/**
 * The readiness view (add-readiness-check tasks 4.1–4.3): one workflow's
 * seven-item readiness checklist with THE ACTION that fixes each item —
 *
 * - the two standing questions as choosers ("If nothing is found" /
 *   "If several match") plus the item-step picker when `cases.item` is
 *   unset; SAVING answers the existing way a document changes — the next
 *   version via the ordinary `import-workflow` path (validated, backup-
 *   synced), so decision 5 holds for free: the new version starts with no
 *   evidence, because the criteria describe THIS document;
 * - effects-settled: a one-tap "Only shows results" confirmation per
 *   unsettled step (design decision 7);
 * - replay-passed: "Run the self-test" (the stored result + first failure
 *   shown when one exists);
 * - trials-confirmed: the trial form (inputs prefilled, months bumped), the
 *   trials so far, and the pending "Is this the right result?" card.
 *
 * The gate line at the top states what readiness means for THIS workflow's
 * schedule (design decision 6: blocking for recording/ai, advisory for
 * import/sample). The record reloads on a short poll so a self-test's or
 * trial's stored evidence appears without a manual refresh; the screen is a
 * thin renderer over the pure `readiness-logic` module.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { ReadinessItemId, RecordingDocument, WorkflowDocument } from '@bwa/workflow-schema'
import { loadWorkflowRecord, workflowOrigin, type WorkflowRecord } from '../../../lib/stores'
import { effectByStepFromRecording } from '../../../recorder/review'
import * as api from '../api'
import {
  NOTHING_FOUND_OPTIONS,
  SEVERAL_OPTIONS,
  answersDiffer,
  applyStandingAnswers,
  firstMismatchText,
  untestedPathsLine,
  itemChoicesOf,
  nextVersionNumber,
  pendingEffectStepIds,
  pendingTrialConfirmation,
  readinessForVersion,
  readinessVersionOf,
  runUnderWayLine,
  scheduleGate,
  standingAnswerNote,
  standingAnswersOf,
  suggestTrialInputs,
  trialHistoryLine,
  type RunsUnderWay,
  type StandingAnswers,
} from '../readiness-logic'
import { formatRelativeTime } from '../view-model'
import { ReadinessItemsList } from './ReadinessItems'
import { TrialConfirmCard } from './TrialConfirmCard'

/** How often the screen re-reads the record while it is open (evidence arrives via the runs). */
const RELOAD_INTERVAL_MS = 4_000

export interface ReadinessViewProps {
  workflowId: string
  /** The shared panel clock for every relative label of a render pass. */
  now: Date
  /** Back to the status view. */
  onDone: () => void
  /** Open the approval screen for the version that passed every check. */
  onApprove: (workflowId: string, version: number) => void
  /** Called after a mutation other views reflect (answers saved, trial started). */
  onChanged?: () => void
}

interface Feedback {
  kind: 'info' | 'error'
  text: string
}

export function ReadinessView({ workflowId, now, onDone, onApprove, onChanged }: ReadinessViewProps) {
  const [record, setRecord] = useState<WorkflowRecord | null>(null)
  const [missing, setMissing] = useState(false)
  const [recording, setRecording] = useState<RecordingDocument | null>(null)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  // In-progress chooser edits, pinned to the version they were made on — a
  // background reload (the poll) must never clobber them, but a SAVED
  // answer creates the next version and the edits fall away naturally.
  const [edits, setEdits] = useState<{ version: number; answers: StandingAnswers } | null>(null)
  // Same rule for the trial form's values.
  const [trialEdits, setTrialEdits] = useState<{ version: number; values: Record<string, string> } | null>(null)

  // Trials and self-tests under way (the record only holds finished ones).
  const [runs, setRuns] = useState<RunsUnderWay | null>(null)

  const reloadRecord = useCallback(async (): Promise<void> => {
    try {
      // The runs FIRST: one that ends in between is then in the record.
      const snapshot = await api.getStatus()
      if (snapshot !== null) setRuns(snapshot)
      const next = await loadWorkflowRecord(workflowId)
      if (next === undefined) {
        setMissing(true)
        return
      }
      setMissing(false)
      setRecord(next)
    } catch {
      setFeedback({ kind: 'error', text: 'Could not read the workflow from storage.' })
    }
  }, [workflowId])

  // The recording (recorder store, device-only): present for recording-origin
  // workflows, absent for imports — its absence is normal, never an error.
  useEffect(() => {
    let cancelled = false
    void api.getRecording(workflowId).then((reply) => {
      if (cancelled) return
      if (reply !== null && reply.found && reply.recording !== null) setRecording(reply.recording)
    })
    return () => {
      cancelled = true
    }
  }, [workflowId])

  useEffect(() => {
    void reloadRecord()
    const timer = setInterval(() => {
      void reloadRecord()
    }, RELOAD_INTERVAL_MS)
    return () => {
      clearInterval(timer)
    }
  }, [reloadRecord])

  if (missing) {
    return (
      <section className="readiness" aria-label="Readiness">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <p className="notice notice--error" role="alert">
          Workflow {workflowId} is not in storage anymore.
        </p>
      </section>
    )
  }
  if (record === null) {
    return (
      <section className="readiness" aria-label="Readiness">
        <p className="muted">Loading the workflow…</p>
      </section>
    )
  }

  const version = readinessVersionOf(record)
  const entry = version === undefined ? undefined : record.versions[version]
  const doc: WorkflowDocument | undefined = entry?.doc
  if (version === undefined || entry === undefined || doc === undefined) {
    return (
      <section className="readiness" aria-label="Readiness">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <h1 className="approval-title">Checks — “{record.name}”</h1>
        <p className="muted">This workflow has no versions yet — record or import one first.</p>
      </section>
    )
  }

  const report = readinessForVersion(record, version)
  const gate = scheduleGate(workflowOrigin(record), report)
  const evidence = entry.evidence
  const confirmedIds = evidence?.effectConfirmedStepIds ?? []
  const recorded = recording !== null ? effectByStepFromRecording(recording) : undefined
  const pendingEffects = pendingEffectStepIds(doc, recorded, confirmedIds)
  const pendingTrial = pendingTrialConfirmation(evidence?.trials ?? [])
  const selfTest = evidence?.selfTest

  // The chooser state: the in-progress edits when they belong to THIS
  // version, otherwise what the document declares.
  const answers = edits !== null && edits.version === version ? edits.answers : standingAnswersOf(doc)
  const setAnswers = (next: StandingAnswers): void => setEdits({ version, answers: next })
  const answersChanged = answersDiffer(doc, answers)

  const itemChoices = itemChoicesOf(doc)
  const showItemPicker = doc.cases?.item === undefined && itemChoices.length > 0

  // The trial form's values: the in-progress edits for THIS version, else
  // the suggestion (resolved values, months bumped one forward).
  const trialValues = trialEdits !== null && trialEdits.version === version ? trialEdits.values : suggestTrialInputs(doc, now)
  const setTrialValue = (name: string, value: string): void => setTrialEdits({ version, values: { ...trialValues, [name]: value } })

  const declaredInputs = Object.entries(doc.inputs)
  const selfTestUnderWay = runUnderWayLine(runs, 'selfTest', workflowId, version)
  const trialUnderWay = runUnderWayLine(runs, 'trial', workflowId, version)

  /** Saves BOTH standing questions and the item pick as the NEXT version (decision 5: it starts with no evidence). */
  const saveAnswers = async (): Promise<void> => {
    setBusy(true)
    setFeedback(null)
    try {
      const nextVersion = nextVersionNumber(record)
      const nextDoc = {
        ...applyStandingAnswers(doc, answers),
        version: nextVersion,
        changeNote: standingAnswerNote(answers),
      }
      const reply = await api.importWorkflow(nextDoc)
      if (reply === null) {
        setFeedback({ kind: 'error', text: 'The background did not answer — the answers were not saved.' })
        return
      }
      if (!reply.ok) {
        const problems = reply.errors ?? []
        setFeedback({
          kind: 'error',
          text: problems.length === 0 ? 'The answers were refused.' : `The answers were refused: ${problems.join(' · ')}`,
        })
        return
      }
      setEdits(null)
      setFeedback({
        kind: 'info',
        text: `Saved as version ${nextVersion} — it starts with no evidence, so the self-test and trials run against it fresh.`,
      })
      onChanged?.()
      await reloadRecord()
    } finally {
      setBusy(false)
    }
  }

  const confirmEffect = async (stepId: string): Promise<void> => {
    setBusy(true)
    setFeedback(null)
    try {
      const reply = await api.setEffectConfirmed(workflowId, version, [stepId])
      if (reply === null || !reply.ok) {
        setFeedback({ kind: 'error', text: reply?.error ?? 'The confirmation could not be stored.' })
        return
      }
      setFeedback({ kind: 'info', text: `Step "${stepId}" confirmed to only show results.` })
      await reloadRecord()
    } finally {
      setBusy(false)
    }
  }

  const startSelfTest = async (): Promise<void> => {
    setBusy(true)
    setFeedback(null)
    try {
      const reply = await api.runSelfTest(workflowId, version)
      if (reply === null) {
        setFeedback({ kind: 'error', text: 'The background did not answer — the self-test was not started.' })
        return
      }
      if (!reply.ok) {
        setFeedback({ kind: 'error', text: reply.error ?? 'The self-test could not start.' })
        return
      }
      await reloadRecord() // the item itself says that it runs
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const startTrial = async (): Promise<void> => {
    setBusy(true)
    setFeedback(null)
    try {
      const reply = await api.startTrialRun(workflowId, version, trialValues)
      if (reply === null) {
        setFeedback({ kind: 'error', text: 'The background did not answer — the trial was not started.' })
        return
      }
      if (!reply.ok) {
        setFeedback({ kind: 'error', text: reply.error ?? 'The trial could not start.' })
        return
      }
      await reloadRecord() // the item itself says that it runs
      onChanged?.()
    } finally {
      setBusy(false)
    }
  }

  const answerTrial = async (runId: string, confirmed: boolean): Promise<void> => {
    setBusy(true)
    setFeedback(null)
    try {
      const reply = await api.confirmTrialRun(workflowId, version, runId, confirmed)
      if (reply === null || !reply.ok) {
        setFeedback({ kind: 'error', text: reply?.error ?? 'The answer could not be stored.' })
        return
      }
      setFeedback({ kind: 'info', text: confirmed ? 'Trial confirmed — one item proven.' : 'Trial rejected — the report names that run.' })
      await reloadRecord()
    } finally {
      setBusy(false)
    }
  }

  const recordNoOtherItems = async (): Promise<void> => {
    setBusy(true)
    setFeedback(null)
    try {
      const reply = await api.setNoOtherItems(workflowId, version)
      if (reply === null || !reply.ok) {
        setFeedback({ kind: 'error', text: reply?.error ?? 'The answer could not be stored.' })
        return
      }
      setFeedback({ kind: 'info', text: 'Recorded: there are no other items to try.' })
      await reloadRecord()
    } finally {
      setBusy(false)
    }
  }

  const itemPicker = showItemPicker ? (
    <ItemPicker
      choices={itemChoices}
      value={answers.item}
      onPick={(id) => setAnswers({ ...answers, item: id })}
    />
  ) : null

  /* The per-item fix slots (task 4.1): each item gets the action that fixes
   * it. The item picker is the fix for both item-dependent document
   * criteria — either one can be answered first; the choosers save together. */
  const fixByItem: Partial<Record<ReadinessItemId, ReactNode>> = {
    'inputs-named': itemPicker,
    'results-defined': itemPicker,
    'empty-case-answered': (
      <OptionChooser
        question="If nothing is found"
        options={NOTHING_FOUND_OPTIONS}
        value={answers.nothingFound}
        onChoose={(value) => setAnswers({ ...answers, nothingFound: value })}
      />
    ),
    'several-case-answered': (
      <OptionChooser
        question="If several match"
        options={SEVERAL_OPTIONS}
        value={answers.several}
        onChoose={(value) => setAnswers({ ...answers, several: value })}
      />
    ),
    'effects-settled':
      pendingEffects.length > 0 ? (
        <div className="row-actions">
          {pendingEffects.map((stepId) => (
            <button key={stepId} type="button" className="btn btn--small" disabled={busy} onClick={() => void confirmEffect(stepId)}>
              Only shows results — {stepId}
            </button>
          ))}
        </div>
      ) : null,
    'replay-passed': (
      <div className="readiness-fix">
        {selfTest !== undefined && (
          <p className="muted readiness-item-reason">
            Last self-test ran {formatRelativeTime(selfTest.ranAt, now)}
            {selfTest.passed ? ' — it passed.' : firstMismatchText(selfTest) !== undefined ? ` — ${firstMismatchText(selfTest)}.` : ' — it failed.'}
          </p>
        )}
        {selfTest !== undefined && untestedPathsLine(selfTest) !== undefined && (
          <p className="notice notice--warn" data-untested-paths>
            {untestedPathsLine(selfTest)}
          </p>
        )}
        {selfTestUnderWay !== undefined && (
          <p className="notice notice--ok" role="status">
            {selfTestUnderWay}
          </p>
        )}
        <div className="row-actions">
          <button type="button" className="btn btn--small btn--primary" disabled={busy || selfTestUnderWay !== undefined} onClick={() => void startSelfTest()}>
            Run the self-test
          </button>
        </div>
      </div>
    ),
    // Without inputs there is nothing to try and the item passes by itself.
    'trials-confirmed': declaredInputs.length === 0 ? undefined : (
      <div className="readiness-fix">
        {pendingTrial !== undefined && (
          <TrialConfirmCard
            trial={pendingTrial}
            busy={busy}
            onConfirm={() => void answerTrial(pendingTrial.runId, true)}
            onReject={() => void answerTrial(pendingTrial.runId, false)}
            onNoOtherItems={() => void recordNoOtherItems()}
          />
        )}
        {trialUnderWay !== undefined && (
          <p className="notice notice--ok" role="status">
            {trialUnderWay}
          </p>
        )}
        <p className="muted readiness-item-reason">
          Run a trial with input values different from the recording (months are bumped one forward), then say whether it fetched the right result.
        </p>
          <div className="on-demand-fields">
            {declaredInputs.map(([name, input]) => (
              <label key={name} className="on-demand-field">
                <span>{name}</span>
                <input
                  className="field-input"
                  type="text"
                  value={trialValues[name] ?? ''}
                  placeholder={input.default === undefined ? 'required' : String(input.default)}
                  onChange={(event) => setTrialValue(name, event.target.value)}
                />
              </label>
            ))}
          </div>
        <div className="row-actions">
          <button type="button" className="btn btn--small btn--primary" disabled={busy || trialUnderWay !== undefined} onClick={() => void startTrial()}>
            Run a trial
          </button>
          <button type="button" className="btn btn--small" disabled={busy} onClick={() => void recordNoOtherItems()}>
            There are no other items
          </button>
        </div>
        {(evidence?.trials ?? []).length > 0 && (
          <ul className="readiness-trials">
            {(evidence?.trials ?? []).map((trial) => (
              <li key={trial.runId} className="muted">
                <code>{trial.runId}</code> · {trialHistoryLine(trial, now, formatRelativeTime)}
              </li>
            ))}
          </ul>
        )}
      </div>
    ),
  }

  return (
    <section className="readiness" aria-label={`Readiness ${record.name}`}>
      <div className="section-head">
        <button type="button" className="btn btn--link" onClick={onDone}>
          ← Back
        </button>
        <button
          type="button"
          className="btn btn--small"
          onClick={() => void reloadRecord()}
          disabled={busy}
          title="Re-read the workflow and its evidence from storage"
        >
          Refresh
        </button>
      </div>

      <h1 className="approval-title">
        Checks — “{record.name}”{' '}
        <span className="muted">
          version {version}
          {record.activeVersion === version ? ' · active' : ''}
        </span>
      </h1>
      <p className="muted">
        Seven checks decide whether this workflow may run on a schedule. Each row says what was checked and what fixes it.
      </p>

      <p className={`notice notice--${gate.blocked ? 'warn' : 'ok'}`} role="status">
        {gate.notice}
      </p>

      {report !== undefined && <ReadinessItemsList items={report.items} fixByItem={fixByItem} />}

      {answersChanged && (
        <div className="readiness-save card">
          <p>
            Save the answers as version {nextVersionNumber(record)}? A new version starts with no evidence — run the self-test and the trials on it
            afterwards.
          </p>
          <div className="actions">
            <button type="button" className="btn btn--primary" disabled={busy} onClick={() => void saveAnswers()}>
              Save answers
            </button>
            <button type="button" className="btn" disabled={busy} onClick={() => setEdits(null)}>
              Discard
            </button>
          </div>
        </div>
      )}

      {report?.ready === true && !answersChanged && record.approvals[version] === undefined && (
        <ReadyCard scheduled={doc.trigger !== undefined} onApprove={() => onApprove(workflowId, version)} />
      )}

      {feedback !== null && (
        <p className={`notice notice--${feedback.kind === 'error' ? 'error' : 'ok'}`} role="status">
          {feedback.text}
        </p>
      )}
    </section>
  )
}

/** The next step once every check passed; scrolls into view, as the list above it is long. */
function ReadyCard({ scheduled, onApprove }: { scheduled: boolean; onApprove: () => void }) {
  const card = useRef<HTMLDivElement>(null)
  useEffect(() => {
    card.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [])
  return (
    <div ref={card} className="card readiness-ready">
      <h2 className="section-title">Every check passed</h2>
      <p>
        {scheduled
          ? 'Next: approve this version. It then runs on its schedule.'
          : 'Next: approve this version. Then start it with “Run now”, or press “Schedule” to let it run by itself.'}
      </p>
      <div className="actions">
        <button type="button" className="btn btn--primary" onClick={onApprove}>
          {scheduled ? 'Approve and schedule' : 'Approve this version'}
        </button>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ */
/* The choosers (task 4.3)                                              */
/* ------------------------------------------------------------------ */

interface OptionChooserProps<T extends string> {
  question: string
  options: Array<{ value: T; label: string }>
  /** The chosen value, undefined = not answered yet. */
  value: T | undefined
  onChoose: (value: T) => void
}

/** The standing questions' chooser: one plain button per answer, the chosen one highlighted. */
function OptionChooser<T extends string>({ question, options, value, onChoose }: OptionChooserProps<T>) {
  return (
    <div>
      <p className="readiness-fix-question">{question}</p>
      <div className="row-actions">
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            aria-pressed={value === option.value}
            className={value === option.value ? 'btn btn--small btn--primary' : 'btn btn--small'}
            onClick={() => onChoose(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  )
}

interface ItemPickerProps {
  choices: Array<{ id: string; label: string }>
  value: string | undefined
  onPick: (id: string) => void
}

/** The item-step picker (only rendered when `cases.item` is unset): a select over the document's own steps. */
function ItemPicker({ choices, value, onPick }: ItemPickerProps) {
  return (
    <div>
      <p className="readiness-fix-question">Which step picks the item to fetch?</p>
      <select
        className="field-input"
        aria-label="The step that picks the item to fetch"
        value={value ?? ''}
        onChange={(event) => {
          if (event.target.value !== '') onPick(event.target.value)
        }}
      >
        <option value="" disabled>
          Pick a step…
        </option>
        {choices.map((choice) => (
          <option key={choice.id} value={choice.id}>
            {choice.label}
          </option>
        ))}
      </select>
    </div>
  )
}
