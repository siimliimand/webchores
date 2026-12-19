import { useEffect, useState } from 'react'
import type { NothingFoundAction, SeveralAction, WorkflowDocument } from '@bwa/workflow-schema'
import { loadWorkflowRecord, type WorkflowRecord } from '../../../lib/stores'
import { applyStandingAnswers, nextVersionNumber, NOTHING_FOUND_OPTIONS, SEVERAL_OPTIONS, standingAnswerNote, standingAnswersOf } from '../readiness-logic'
import { StandingChoice } from './BuilderStartControls'

/**
 * The workflow page's place to change what a run does when nothing, or more
 * than one thing, is found (add-ai-led-building 3.5). Saving makes a new
 * version, which the user approves like any other change.
 */
export function StandingAnswersForm({ workflowId, onSaved }: { workflowId: string; onSaved?: () => void }) {
  const [record, setRecord] = useState<WorkflowRecord | null>(null)
  const [edits, setEdits] = useState<{ nothingFound?: NothingFoundAction; several?: SeveralAction }>({})
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let cancelled = false
    void loadWorkflowRecord(workflowId).then((loaded) => {
      if (!cancelled) setRecord(loaded ?? null)
    })
    return () => {
      cancelled = true
    }
  }, [workflowId])

  if (record === null) return null
  const latest = Math.max(...Object.keys(record.versions).map(Number))
  const doc: WorkflowDocument | undefined = record.versions[latest]?.doc
  if (doc === undefined) return null
  const current = standingAnswersOf(doc)
  const answers = { ...current, ...edits }
  const changed = answers.nothingFound !== current.nothingFound || answers.several !== current.several

  const save = async (): Promise<void> => {
    setBusy(true)
    setMessage(null)
    const version = nextVersionNumber(record)
    // Loaded at the click: the workflow page itself needs no browser API to render.
    const api = await import('../api')
    const reply = await api.importWorkflow({ ...applyStandingAnswers(doc, answers), version, changeNote: standingAnswerNote(edits) })
    setBusy(false)
    if (reply === null || !reply.ok) {
      setMessage({ error: true, text: 'That could not be saved. Try again.' })
      return
    }
    setRecord((await loadWorkflowRecord(workflowId)) ?? null)
    setEdits({})
    setMessage({ error: false, text: 'Saved. Approve the new version to use it.' })
    onSaved?.()
  }

  return (
    <div data-standing-form>
      <StandingChoice<NothingFoundAction>
        view={{ name: 'nothingFound', legend: 'If I find nothing', options: NOTHING_FOUND_OPTIONS }}
        chosen={answers.nothingFound ?? null}
        onChoose={(value) => setEdits((before) => ({ ...before, nothingFound: value }))}
      />
      <StandingChoice<SeveralAction>
        view={{ name: 'several', legend: 'If several things match', options: SEVERAL_OPTIONS }}
        chosen={answers.several ?? null}
        onChoose={(value) => setEdits((before) => ({ ...before, several: value }))}
      />
      {changed && (
        <button type="button" className="btn btn--primary btn--small" disabled={busy} onClick={() => void save()}>
          Save
        </button>
      )}
      {message !== null && (
        <p className={`notice notice--${message.error ? 'error' : 'ok'}`} role="status">
          {message.text}
        </p>
      )}
    </div>
  )
}
