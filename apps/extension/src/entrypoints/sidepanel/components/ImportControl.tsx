/**
 * File-import control (task 4.4): a JSON file input, enabled only behind the
 * background-owned developer flag (`devFlags.importWorkflowFile`, task 4.12's
 * status poll re-reads it each tick via `readDevFlags`). The flow runs the
 * REAL path of design.md decision 16: read file → JSON.parse → send
 * `import-workflow { doc }` → the background validates → on success the panel
 * opens the approval screen for the imported version (approve → schedule).
 * Validation errors render inline as the named codes + paths; nothing alerts.
 */

import { useRef, useState } from 'react'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { asWorkflowDocument, importWorkflow } from '../api'

export interface ImportControlProps {
  enabled: boolean
  /** Success: the panel opens the approval screen for this version. */
  onImported: (workflowId: string, version: number, doc: WorkflowDocument) => void
}

export function ImportControl({ enabled, onImported }: ImportControlProps) {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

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

  if (!enabled) {
    return (
      <section className="import import--disabled">
        <h2 className="section-title">Import workflow file</h2>
        <p className="muted" title="Developer flag off">
          <input type="file" accept="application/json" disabled aria-label="Import workflow JSON" />
          {' '}Import is gated by a developer flag (off).
        </p>
      </section>
    )
  }

  return (
    <section className="import">
      <h2 className="section-title">Import workflow file</h2>
      <input
        ref={inputRef}
        type="file"
        accept="application/json"
        disabled={busy}
        aria-label="Import workflow JSON"
        onChange={(event) => handleChange(event.target.files)}
      />
      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
