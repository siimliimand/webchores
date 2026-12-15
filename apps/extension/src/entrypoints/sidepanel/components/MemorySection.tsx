/**
 * What a workflow remembers (add-workflow-memory task 5.2): each remembered
 * input's next value (set, reset) and each growing collection's rows (save
 * again, clear after a confirmation). Renders nothing for a workflow without
 * memory. Every action is unavailable while a run of the workflow is
 * unfinished; the store refuses it too (memory-store-access).
 *
 * The component loads what it shows itself (`access`), so a test passes
 * plain functions and the panel passes nothing.
 */

import { useCallback, useEffect, useState } from 'react'
import { loadWorkflowRecord } from '../../../lib/stores'
import {
  buildMemoryView,
  CLEARED_NOTE,
  EMPTY_MEMORY,
  hasMemoryView,
  MEMORY_BUSY_NOTE,
  type MemorySnapshot,
} from '../memory-logic'
import * as store from '../memory-store-access'
import type { WorkflowDocument } from '@bwa/workflow-schema'

export interface MemoryAccess {
  loadDoc(workflowId: string, version: number): Promise<WorkflowDocument | undefined>
  load(workflowId: string): Promise<MemorySnapshot>
  setValue(workflowId: string, name: string, type: string, text: string): Promise<store.EditResult>
  resetValue(workflowId: string, name: string): Promise<store.EditResult>
  clear(workflowId: string, stepId: string): Promise<store.EditResult>
  saveAgain(workflowId: string, stepId: string): Promise<store.EditResult>
}

/** Saves through the panel's own blob URL: Chrome overwrites the file in Downloads. */
async function downloadOverwriting(url: string, filename: string): Promise<void> {
  const downloads = (globalThis as unknown as { chrome?: { downloads?: { download(options: { url: string; filename: string; conflictAction: string; saveAs: boolean }): Promise<number> } } }).chrome?.downloads
  if (downloads === undefined) throw new Error('the downloads permission is not granted')
  await downloads.download({ url, filename, conflictAction: 'overwrite', saveAs: false })
}

export const realMemoryAccess: MemoryAccess = {
  loadDoc: async (workflowId, version) => (await loadWorkflowRecord(workflowId))?.versions[version]?.doc,
  load: store.loadMemorySnapshot,
  setValue: (workflowId, name, type, text) => store.setRememberedValue(workflowId, name, type, text, new Date()),
  resetValue: store.resetRememberedValue,
  clear: store.clearCollection,
  saveAgain: (workflowId, stepId) => store.saveCollectionAgain(workflowId, stepId, downloadOverwriting),
}

export interface MemorySectionProps {
  workflowId: string
  /** The active version whose document declares the memory. */
  version: number
  /** True while a run of this workflow is queued, running or waiting. */
  runUnfinished: boolean
  access?: MemoryAccess
}

export function MemorySection({ workflowId, version, runUnfinished, access = realMemoryAccess }: MemorySectionProps) {
  const [doc, setDoc] = useState<WorkflowDocument | undefined>(undefined)
  const [memory, setMemory] = useState<MemorySnapshot>(EMPTY_MEMORY)
  const [editing, setEditing] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [confirmClear, setConfirmClear] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  const reload = useCallback(async (): Promise<void> => {
    try {
      setMemory(await access.load(workflowId))
    } catch {
      // Storage unreadable: the section shows what it has, never breaks the page.
    }
  }, [access, workflowId])

  useEffect(() => {
    let alive = true
    void access
      .loadDoc(workflowId, version)
      .then((loaded) => {
        if (alive) setDoc(loaded)
      })
      .catch(() => undefined)
    void reload()
    return () => {
      alive = false
    }
  }, [access, workflowId, version, reload, runUnfinished])

  if (doc === undefined) return null
  const view = buildMemoryView(doc, memory)
  if (!hasMemoryView(view)) return null

  const run = async (action: () => Promise<store.EditResult>, done?: string): Promise<void> => {
    const result = await action()
    setNote(result.ok ? (done ?? null) : result.error)
    if (result.ok) {
      setEditing(null)
      setConfirmClear(null)
    }
    await reload()
  }

  return (
    <section className="card memory-section" aria-label="What it remembers">
      <h2 className="section-title">What it remembers</h2>
      {runUnfinished && <p className="muted">{MEMORY_BUSY_NOTE}</p>}

      {view.values.map((value) => (
        <div key={value.name} className="memory-value">
          <p>
            <strong>{value.name}</strong>: the next run uses <span data-memory-next={value.name}>{value.next}</span>
            {value.stored ? '' : ' (the starting value)'}.
          </p>
          {editing === value.name ? (
            <div className="actions">
              <input aria-label={`New value for ${value.name}`} value={draft} onChange={(event) => setDraft(event.target.value)} />
              <button type="button" className="btn btn--small btn--primary" onClick={() => void run(() => access.setValue(workflowId, value.name, value.type, draft))}>
                Save value
              </button>
              <button type="button" className="btn btn--small" onClick={() => setEditing(null)}>
                Cancel
              </button>
            </div>
          ) : (
            <div className="actions">
              <button
                type="button"
                className="btn btn--small"
                disabled={runUnfinished}
                onClick={() => {
                  setDraft(value.next)
                  setEditing(value.name)
                  setNote(null)
                }}
              >
                Set value
              </button>
              <button type="button" className="btn btn--small" disabled={runUnfinished || !value.stored} onClick={() => void run(() => access.resetValue(workflowId, value.name))}>
                Start again
              </button>
            </div>
          )}
        </div>
      ))}

      {view.collections.map((collection) => (
        <div key={collection.stepId} className="memory-collection">
          <p>
            <strong>{collection.file}</strong>: {collection.summary}
          </p>
          <p className="muted">{collection.note}</p>
          {collection.warning !== null && (
            <p className="notice notice--warn" role="note">
              {collection.warning}
            </p>
          )}
          {confirmClear === collection.stepId ? (
            <div className="actions">
              <p>
                Clear {collection.rows} row{collection.rows === 1 ? '' : 's'}? The file in Downloads stays as it is.
              </p>
              <button type="button" className="btn btn--small btn--primary" onClick={() => void run(() => access.clear(workflowId, collection.stepId), CLEARED_NOTE)}>
                Yes, clear
              </button>
              <button type="button" className="btn btn--small" onClick={() => setConfirmClear(null)}>
                Cancel
              </button>
            </div>
          ) : (
            <div className="actions">
              <button
                type="button"
                className="btn btn--small"
                disabled={runUnfinished || !collection.canSave}
                onClick={() => void run(() => access.saveAgain(workflowId, collection.stepId), `Saved "${collection.file}" again.`)}
              >
                Save file again
              </button>
              <button
                type="button"
                className="btn btn--small"
                disabled={runUnfinished || !collection.canClear}
                onClick={() => {
                  setConfirmClear(collection.stepId)
                  setNote(null)
                }}
              >
                Clear
              </button>
            </div>
          )}
        </div>
      ))}
      {note !== null && (
        <p className="muted" role="status">
          {note}
        </p>
      )}
    </section>
  )
}
