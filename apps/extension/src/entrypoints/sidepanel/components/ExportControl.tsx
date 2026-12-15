/**
 * File-export control (task 1.3 of add-store-thin-build): one row per
 * workflow; the button saves the workflow's active (or latest) version as a
 * JSON file — exactly the stored WorkflowDocument, so a file round-trips
 * byte-stable at the JSON-data level (workflow-schema spec: "Workflows are
 * portable files"; the store-level round-trip is pinned by
 * src/export-workflow.test.ts).
 *
 * The download uses the classic blob + `<a download>` pattern, which works
 * in an extension page like this one (URL.createObjectURL → anchor click →
 * revoke). The document arrives over the `export-workflow` protocol message
 * — the panel never reads the workflow store itself (single-writer
 * contract, lib/stores.ts header).
 *
 * This module stays free of `#imports` / api.ts on purpose: the pure pieces
 * (`exportFilename`, `saveTextAs`) must stay unit-testable in plain Node,
 * so App.tsx wires the I/O through the `onExport` prop.
 */

import { useState } from 'react'
import type { ExportWorkflowReply } from '../../../lib/protocol'

/** Pure: the export filename for one workflow version (task 1.3). */
export function exportFilename(workflowId: string, version: number): string {
  return `${workflowId}.v${version}.json`
}

/** The bundled sample workflow's filename when the panel saves it (task 1.2). */
export const SAMPLE_WORKFLOW_FILENAME = 'sample-workflow.json'

/**
 * The browser seams the blob-anchor download needs (injected so tests can
 * fake them — the real DOM dance never runs in Node).
 */
export interface SaveTextDeps {
  /** Wrap the text in a Blob and mint its object URL. */
  createObjectUrl(blob: Blob): string
  /** Append an `<a download>` for the URL, click it, remove it. */
  triggerDownload(url: string, filename: string): void
  /** Release the object URL (always, even when the click failed). */
  revokeObjectUrl(url: string): void
}

/** The real browser deps (side panel = extension page context). */
const BROWSER_SAVE_DEPS: SaveTextDeps = {
  createObjectUrl: (blob) => URL.createObjectURL(blob),
  triggerDownload: (url, filename) => {
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = filename
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
  },
  revokeObjectUrl: (url) => URL.revokeObjectURL(url),
}

/**
 * Save `text` as `filename` through the blob + anchor download. The URL is
 * revoked in a `finally` so a failed click never leaks the blob.
 */
export function saveTextAs(text: string, filename: string, deps: SaveTextDeps = BROWSER_SAVE_DEPS): void {
  const blob = new Blob([text], { type: 'application/json' })
  const url = deps.createObjectUrl(blob)
  try {
    deps.triggerDownload(url, filename)
  } finally {
    deps.revokeObjectUrl(url)
  }
}

export interface ExportControlProps {
  /** One row per workflow, as `toExportWorkflowRows` derives it. */
  workflows: Array<{ workflowId: string; name: string; version: number }>
  /** The I/O half (`api.exportWorkflow`): `version` omitted → active-or-newest. */
  onExport: (workflowId: string, version?: number) => Promise<ExportWorkflowReply | null>
}

export function ExportControl({ workflows, onExport }: ExportControlProps) {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleExport = async (row: { workflowId: string; name: string; version: number }): Promise<void> => {
    setError(null)
    setBusyId(row.workflowId)
    try {
      const reply = await onExport(row.workflowId, row.version)
      if (reply === null) {
        setError('The background did not answer the export — try again in a moment.')
        return
      }
      if (!reply.ok || reply.doc === undefined || reply.version === undefined) {
        setError(reply.error ?? `Export of “${row.name}” failed.`)
        return
      }
      // Exactly the stored document — the file is the version's doc as the
      // store returned it, only re-indented for a human reader.
      saveTextAs(JSON.stringify(reply.doc, null, 2), exportFilename(reply.workflowId, reply.version))
    } finally {
      setBusyId(null)
    }
  }

  return (
    <section className="export" aria-label="Export workflow file">
      <h2 className="section-title">Save a workflow to a file</h2>
      {workflows.length === 0 ? (
        <p className="muted">You have no workflows yet. A saved file is how you move one to another computer.</p>
      ) : (
        <ul className="export-list">
          {workflows.map((row) => (
            <li key={row.workflowId} className="export-row">
              <button
                type="button"
                className="btn btn--small"
                disabled={busyId !== null}
                onClick={() => void handleExport(row)}
                title={`Save version ${row.version} as a JSON file`}
              >
                {busyId === row.workflowId ? 'Saving…' : `Export “${row.name}” v${row.version}`}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error !== null && (
        <p className="notice notice--error" role="alert">
          {error}
        </p>
      )}
    </section>
  )
}
