/**
 * File-import control (task 4.4, unflagged since add-store-thin-build task
 * 1.3): a JSON file input, always offered — import is the user-authoring
 * path in a build without the recorder. The flow runs the REAL path of
 * design.md decision 16: read file → JSON.parse → send
 * `import-workflow { doc }` → the background validates → on success the
 * panel opens the approval screen for the imported version (approve →
 * schedule). Validation errors render inline as the named codes + paths;
 * nothing alerts.
 *
 * Task 1.2 support: a "Save the sample workflow file" affordance copies the
 * bundled sample (a package file, `sample-workflow.json` at the output
 * root) into Downloads via the same explicit blob-anchor download the
 * export uses — so a reviewer can then import it through the normal file
 * pick above. Nothing auto-loads or pre-approves it: the file only reaches
 * the workflow store through that pick.
 */

import { useRef, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { asWorkflowDocument, importWorkflow, sampleWorkflowUrl } from '../api'
import { onboardingCopy } from '../../../onboarding/copy'
import { isWriteRefusal } from '../../../onboarding/write-refusal'
import { SAMPLE_WORKFLOW_FILENAME, saveTextAs } from './ExportControl'

export interface ImportControlProps {
  /** Success: the panel opens the approval screen for this version. */
  onImported: (workflowId: string, version: number, doc: WorkflowDocument) => void
  /**
   * add-onboarding (task 2.4): opens the guide focused on the "what
   * version 1 can do" card — rendered ONLY next to a write refusal
   * (isWriteRefusal guards it). Optional so existing test renders stay
   * valid; App passes the callback.
   */
  onOpenWhatVersion1CanDo?: () => void
}

export function ImportControl({ onImported, onOpenWhatVersion1CanDo }: ImportControlProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [sampleBusy, setSampleBusy] = useState(false)
  const [sampleError, setSampleError] = useState<string | null>(null)

  const handleChange = (files: FileList | null): void => {
    setError(null)
    const file = files?.[0]
    // Reset so picking the same file again re-triggers change.
    if (inputRef.current !== null) inputRef.current.value = ''
    if (file === undefined) return
    void handleFile(file)
  }

  const handleFile = async (file: File): Promise<void> => {
    setBusy(true)
    try {
      const text = await file.text()
      let parsed: unknown
      try {
        parsed = JSON.parse(text) as unknown
      } catch {
        setError('That file is not valid JSON.')
        return
      }
      const doc = asWorkflowDocument(parsed)
      if (doc === null) {
        setError('That file does not look like a workflow document (missing id or steps).')
        return
      }
      const reply = await importWorkflow(doc)
      if (reply === null) {
        setError('The background did not answer the import — try again in a moment.')
        return
      }
      if (!reply.ok) {
        // Named validation codes + paths, exactly as the background reports them.
        const problems = reply.errors ?? []
        setError(problems.length === 0 ? 'Import failed validation.' : `Import failed validation: ${problems.join(' · ')}`)
        return
      }
      if (reply.workflowId === undefined || reply.version === undefined) {
        setError('Import succeeded but the reply lacked a version — reopen the panel.')
        return
      }
      setError(null)
      onImported(reply.workflowId, reply.version, doc)
    } finally {
      setBusy(false)
    }
  }

  // Task 1.2: fetch the package file (an extension-page fetch of its own
  // resource is local-only) and hand it to Downloads. Any failure is honest
  // inline text; the sample is never fetched or loaded automatically.
  const handleSaveSample = async (): Promise<void> => {
    setSampleError(null)
    setSampleBusy(true)
    try {
      let text: string
      try {
        const reply = await fetch(sampleWorkflowUrl())
        if (!reply.ok) {
          setSampleError(`The sample workflow file could not be read (HTTP ${reply.status}).`)
          return
        }
        text = await reply.text()
      } catch {
        setSampleError('The sample workflow file could not be read — is the extension intact?')
        return
      }
      saveTextAs(text, SAMPLE_WORKFLOW_FILENAME)
    } finally {
      setSampleBusy(false)
    }
  }

  return (
    <section className="import">
      <h2 className="section-title">Add a workflow from a file</h2>
      <input
        ref={inputRef}
        type="file"
        accept="application/json"
        disabled={busy}
        aria-label="Import workflow JSON"
        onChange={(event) => handleChange(event.target.files)}
      />
      <p className="muted">
        Don't have a file yet?{' '}
        <button type="button" className="btn btn--link" disabled={sampleBusy} onClick={() => void handleSaveSample()}>
          Save the sample workflow file
        </button>{' '}
        and choose it here.
      </p>
      {sampleError !== null && (
        <p className="notice notice--error" role="alert">
          {sampleError}
        </p>
      )}
      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
          {/* add-onboarding (task 2.4): a WRITE refusal (EFFECT_WRITE or
              permissions.writes among the validation problems) links the
              guide's "what version 1 can do" card. */}
          {onOpenWhatVersion1CanDo !== undefined && isWriteRefusal(error) && (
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
