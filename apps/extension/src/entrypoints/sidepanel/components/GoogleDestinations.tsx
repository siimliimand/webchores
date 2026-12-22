/**
 * The workflow's page: which Google file each saving step adds rows to (task 7.6 of
 * add-condition-paths-tabs-and-google-files). The choice is kept on this device only and can be changed here.
 * Renders nothing for a workflow without a Google destination, and in a build without Google.
 */

import { useCallback, useEffect, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { loadWorkflowRecord } from '../../../lib/stores'
import { clearGoogleChoice } from '../../../google/choice'
import { describeSheet } from '../../../google/files'
import { chromeGoogleAuth } from '../../../google/auth'
import { chooseSheet, connect, createFor, destinationsOf, googleStepsOf, isConnected, pickFor, type GooglePanelDeps, type StepDestination } from '../../../google/panel'
import { WHEN_ROWS_ARE_ADDED, choiceLine, kindName } from '../google-logic'
import { googleEnabled, realGoogleDeps } from '../google-access'

export interface DestinationsAccess {
  enabled(): boolean
  deps(): GooglePanelDeps
  loadDoc(workflowId: string, version: number): Promise<WorkflowDocument | undefined>
}

export const realDestinationsAccess: DestinationsAccess = {
  enabled: googleEnabled,
  deps: realGoogleDeps,
  loadDoc: async (workflowId, version) => (await loadWorkflowRecord(workflowId))?.versions[version]?.doc,
}

export function GoogleDestinations({ workflowId, version, access = realDestinationsAccess }: { workflowId: string; version: number; access?: DestinationsAccess }) {
  const [doc, setDoc] = useState<WorkflowDocument | undefined>(undefined)
  const [steps, setSteps] = useState<StepDestination[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sheets, setSheets] = useState<{ stepId: string; tabs: Array<{ sheetId: number; title: string }> } | null>(null)
  const enabled = access.enabled()

  const reload = useCallback(
    async (loaded: WorkflowDocument | undefined): Promise<void> => {
      if (loaded !== undefined) setSteps(await destinationsOf(workflowId, loaded))
    },
    [workflowId],
  )

  useEffect(() => {
    if (!enabled) return
    let alive = true
    void access.loadDoc(workflowId, version).then((loaded) => {
      if (!alive) return
      setDoc(loaded)
      void reload(loaded)
    })
    return () => {
      alive = false
    }
  }, [access, enabled, reload, version, workflowId])

  if (!enabled || doc === undefined || googleStepsOf(doc).length === 0) return null

  /** Google must be connected first: the person's click opens Google's own consent. */
  const withAccess = async (action: () => Promise<void>): Promise<void> => {
    // The permission prompt needs the live click, so it is asked before any await.
    const deps = access.deps()
    const permission = deps.requestIdentity?.() ?? Promise.resolve(true)
    setBusy(true)
    setNote(null)
    try {
      if ((await permission) === false) {
        setNote('Google was not connected. Nothing was changed.')
        return
      }
      if (!(await isConnected(deps))) {
        const outcome = await connect(deps, permission)
        if (!outcome.ok) {
          setNote(outcome.error)
          return
        }
      }
      await action()
    } finally {
      await reload(doc)
      setBusy(false)
    }
  }

  return (
    <section className="card" aria-label="Google files" data-google-destinations>
      <h2 className="section-title">Where the rows go</h2>
      {steps.map((step) => {
        const name = kindName(step.kind)
        return (
          <div key={step.stepId} data-google-step={step.stepId}>
            <p>{choiceLine(step, step.choice, step.waiting)}</p>
            <div className="actions">
              <button type="button" className="btn btn--small" disabled={busy} onClick={() => void withAccess(() => pickFor(access.deps(), workflowId, step))}>
                {step.choice === undefined ? `Choose a ${name}` : `Choose another ${name}`}
              </button>
              <button
                type="button"
                className="btn btn--small"
                disabled={busy}
                onClick={() =>
                  void withAccess(async () => {
                    const made = await createFor(access.deps(), workflowId, step, `${doc.name}`)
                    if (!made.ok) setNote(made.error)
                  })
                }
              >
                Create a new {name}
              </button>
              {step.choice?.kind === 'google_sheet' && (
                <button
                  type="button"
                  className="btn btn--small"
                  data-choose-sheet
                  disabled={busy}
                  onClick={() =>
                    void withAccess(async () => {
                      const deps = access.deps()
                      const info = await describeSheet({ fetch: deps.fetch, auth: chromeGoogleAuth(deps.identity, false) }, step.choice?.fileId ?? '')
                      setSheets({ stepId: step.stepId, tabs: info.tabs })
                    })
                  }
                >
                  Choose the sheet
                </button>
              )}
              {step.choice !== undefined && (
                <button type="button" className="btn btn--small" disabled={busy} onClick={() => void clearGoogleChoice(workflowId, step.stepId).then(() => reload(doc))}>
                  Forget this file
                </button>
              )}
            </div>
            {sheets?.stepId === step.stepId && (
              <fieldset data-sheet-choice>
                <legend>Which sheet of “{step.choice?.name}”?</legend>
                {sheets.tabs.map((tab) => (
                  <label key={tab.sheetId}>
                    <input
                      type="radio"
                      name={`sheet-${step.stepId}`}
                      checked={step.choice?.sheetId === tab.sheetId}
                      onChange={() => void chooseSheet(workflowId, step.stepId, { sheetId: tab.sheetId, sheetTitle: tab.title }).then(() => reload(doc))}
                    />{' '}
                    {tab.title}
                  </label>
                ))}
              </fieldset>
            )}
          </div>
        )
      })}
      {note !== null && (
        <p className="notice notice--warn" role="alert" data-google-note>
          {note}
        </p>
      )}
      <p className="muted">{WHEN_ROWS_ARE_ADDED}</p>
    </section>
  )
}
