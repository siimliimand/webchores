/**
 * Inspect view (task 4.4, design.md decision 9): recording and draft SIDE
 * BY SIDE for hand-finishing — developer and pilot tooling, gated on the
 * `recorderInspect` dev flag exactly like ImportControl gates on its flag.
 *
 * Left column: the recording's steps with FULL capture detail — every
 * locator candidate with its capture-time match count and `within` scope
 * proposal, accessibility role/name, the page URL/title, the typed note,
 * the effect answer and the money lock. Right column: the draft's steps
 * (version 1 of the workflow record, loaded via `loadWorkflowRecord`) with
 * its locators and synthesized expectations. The mappings are pure helpers
 * in recorder/plainLanguage.ts (tested); this component loads and renders.
 */

import { useCallback, useEffect, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { renderWorkflow } from '@bwa/workflow-schema'
import { loadWorkflowRecord } from '../../../lib/stores'
import type { RecordingDocument } from '@bwa/workflow-schema'
import { toCaptureDetailView, toDraftStepView } from '../../../recorder/plainLanguage'
import * as api from '../api'

export interface InspectViewProps {
  workflowId: string
  onDone: () => void
}

export function InspectView({ workflowId, onDone }: InspectViewProps) {
  const [recording, setRecording] = useState<RecordingDocument | null>(null)
  const [draft, setDraft] = useState<WorkflowDocument | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async (): Promise<void> => {
    const reply = await api.getRecording(workflowId)
    if (reply === null) {
      setError('The background did not answer — the recording could not be loaded.')
      return
    }
    if (!reply.found || reply.recording === null) {
      setError(`No recording exists for workflow "${workflowId}".`)
      return
    }
    setError(null)
    setRecording(reply.recording)
    // The draft is the workflow record's version 1 (recorder/draft.ts
    // always writes version 1); missing means "not created yet".
    try {
      const record = await loadWorkflowRecord(workflowId)
      setDraft(record?.versions[1]?.doc ?? null)
    } catch {
      setDraft(null)
    }
  }, [workflowId])

  useEffect(() => {
    void load()
  }, [load])

  const draftSentences = draft !== null ? renderWorkflow(draft).steps : []

  return (
    <section className="inspect" aria-label={`Inspect ${workflowId}`}>
      <button type="button" className="btn btn--link" onClick={onDone}>
        ← Back to workflows
      </button>
      <h1 className="approval-title">
        Inspect <span className="muted">{workflowId}</span>
      </h1>

      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}

      {recording !== null && (
        <div className="inspect-columns">
          <div className="inspect-pane card">
            <h2 className="section-title">Recording — {recording.name}</h2>
            <ol className="inspect-steps">
              {recording.steps.map((step) => {
                const detail = toCaptureDetailView(step)
                return (
                  <li key={step.id} className="inspect-step">
                    <code>{step.id}</code> {detail.sentence}
                    <p className="muted">
                      {detail.url}
                      {detail.title !== null ? ` — “${detail.title}”` : ''}
                    </p>
                    {detail.a11yLine !== null && <p className="muted">a11y: {detail.a11yLine}</p>}
                    <ul className="inspect-candidates">
                      {detail.candidates.map((candidate) => (
                        <li key={candidate.locator} className="muted">
                          <code>{candidate.locator}</code> · matches {candidate.matches}
                          {candidate.within !== null ? ` · within ${candidate.within}` : ''}
                        </li>
                      ))}
                    </ul>
                    {detail.valueInput !== null && <p className="muted">marked input: {detail.valueInput}</p>}
                    {detail.note !== null && <p className="muted">note: {detail.note}</p>}
                    {detail.effectAnswer !== null && <p className="muted">effect answer: {detail.effectAnswer}</p>}
                    {detail.moneyLocked && <p className="inspect-lock">money-locked: write</p>}
                    {detail.screenshot !== null && <p className="muted">screenshot captured</p>}
                  </li>
                )
              })}
            </ol>
          </div>

          <div className="inspect-pane card">
            <h2 className="section-title">Draft {draft === null ? '(not created yet)' : `v${draft.version}`}</h2>
            {draft === null ? (
              <p className="muted">
                No draft version 1 yet — create one from the recording's review screen, then reopen this view.
              </p>
            ) : (
              <ol className="inspect-steps">
                {draft.steps.map((step, index) => {
                  const view = toDraftStepView(step)
                  const sentence = draftSentences[index] ?? step.type
                  return (
                    <li key={step.id} className="inspect-step">
                      <code>{step.id}</code> {sentence}
                      {view.locators.length > 0 && (
                        <ul className="inspect-candidates">
                          {view.locators.map((locator) => (
                            <li key={locator} className="muted">
                              <code>{locator}</code>
                            </li>
                          ))}
                        </ul>
                      )}
                      {view.expectLine !== null && <p className="muted">expect: {view.expectLine}</p>}
                    </li>
                  )
                })}
              </ol>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
