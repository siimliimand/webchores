import { getStorageDriver } from '../lib/storage'
import { GoogleWriteError, retryDelayMinutes, type GoogleFailure } from './errors'
import { MAX_BATCH_ROWS, addRowsToSheet } from './sheet'
import { addLinesToDoc } from './doc'
import { loadGoogleChoice } from './choice'
import type { GoogleDeps } from './client'

/**
 * Rows that are committed with a succeeded run but not yet in the Google file
 * (design decisions 13 and 14). Each batch has an id that is saved BEFORE the
 * first send and never changes, so a lost answer is settled by the file's marker.
 */
export interface WaitingBatch {
  batchId: string
  rows: Array<Record<string, string>>
}

export interface WaitingRows {
  kind: 'google_sheet' | 'google_doc'
  /** `webchores:<workflow>:<step>`: the marker's key (Sheet) or prefix (Doc). */
  marker: string
  columns: string[]
  numbers: string[]
  /** A Doc's line template; absent means the values joined by " – ". */
  line?: string
  batches: WaitingBatch[]
  /** Failed attempts since the last success. */
  attempts: number
  /** ISO moment of the next attempt by alarm; absent while the user has to act. */
  retryAt?: string
  /** What the panel says the user can do, when only they can fix it. */
  needs?: GoogleFailure
  needsColumn?: string
}

export const GOOGLE_WAITING_KEY_PREFIX = 'googleWaiting:'

export function googleWaitingKey(workflowId: string, stepId: string): string {
  return `${GOOGLE_WAITING_KEY_PREFIX}${workflowId}:${stepId}`
}

export async function loadWaitingRows(workflowId: string, stepId: string): Promise<WaitingRows | undefined> {
  return getStorageDriver().get<WaitingRows>(googleWaitingKey(workflowId, stepId))
}

/** Splits new rows into batches of at most 500, each with an id from `newId`. */
export function makeBatches(rows: Array<Record<string, string>>, newId: () => string): WaitingBatch[] {
  const batches: WaitingBatch[] = []
  for (let from = 0; from < rows.length; from += MAX_BATCH_ROWS) {
    batches.push({ batchId: newId(), rows: rows.slice(from, from + MAX_BATCH_ROWS) })
  }
  return batches
}

/** One line of a Doc from a row and the step's template. */
export function lineOf(template: string | undefined, columns: string[], row: Record<string, string>): string {
  if (template === undefined) return columns.map((name) => row[name] ?? '').join(' – ')
  return template.replace(/\{\{\s*([^{}]+?)\s*\}\}/g, (_match, name: string) => row[name] ?? '')
}

export interface SendSummary {
  sent: number
  remaining: number
  /** A step with nothing waiting, or one that went through completely, has none. */
  failure?: GoogleFailure
  needsColumn?: string
}

/**
 * Sends the waiting batches of one step, in order. A batch leaves the list only
 * after Google confirmed it (or its marker shows it is already there); on a
 * failure the rest stays, with the next attempt by alarm or what the user has to do.
 */
export async function sendWaitingRows(deps: GoogleDeps, workflowId: string, stepId: string, now: Date): Promise<SendSummary> {
  const driver = getStorageDriver()
  const waiting = await loadWaitingRows(workflowId, stepId)
  if (waiting === undefined || waiting.batches.length === 0) return { sent: 0, remaining: 0 }
  const choice = await loadGoogleChoice(workflowId, stepId)
  const save = async (next: WaitingRows): Promise<void> => {
    if (next.batches.length === 0) await driver.remove(googleWaitingKey(workflowId, stepId))
    else await driver.set(googleWaitingKey(workflowId, stepId), next)
  }
  if (choice === undefined || choice.kind !== waiting.kind) {
    await save({ ...waiting, needs: 'choose-another-file', retryAt: undefined })
    return { sent: 0, remaining: waiting.batches.length, failure: 'choose-another-file' }
  }
  let current: WaitingRows = { ...waiting }
  let sent = 0
  while (current.batches.length > 0) {
    // Read again before every batch: a run may have committed more rows meanwhile, and a stale copy must never overwrite them.
    current = (await loadWaitingRows(workflowId, stepId)) ?? { ...current, batches: [] }
    if (current.batches.length === 0) break
    const batch = current.batches[0]!
    try {
      if (choice.kind === 'google_sheet') {
        if (choice.sheetId === undefined || choice.sheetTitle === undefined) throw new GoogleWriteError('choose-another-file', 'No sheet was chosen.')
        await addRowsToSheet(deps, { fileId: choice.fileId, sheetId: choice.sheetId, sheetTitle: choice.sheetTitle }, {
          batchId: batch.batchId, metadataKey: current.marker, columns: current.columns, numbers: current.numbers, rows: batch.rows,
          ...(choice.columns !== undefined ? { matching: choice.columns } : {}),
        })
      } else {
        await addLinesToDoc(deps, { fileId: choice.fileId }, {
          batchId: batch.batchId, rangePrefix: current.marker, lines: batch.rows.map((row) => lineOf(current.line, current.columns, row)),
        })
      }
    } catch (error) {
      if (!(error instanceof GoogleWriteError)) throw error
      const attempts = current.attempts + 1
      const retry = error.failure === 'retry-later'
      current = {
        ...((await loadWaitingRows(workflowId, stepId)) ?? current),
        attempts,
        needs: retry ? undefined : error.failure,
        needsColumn: error.column,
        retryAt: retry ? new Date(now.getTime() + retryDelayMinutes(current.attempts) * 60_000).toISOString() : undefined,
      }
      await save(current)
      return { sent, remaining: current.batches.length, failure: error.failure, ...(error.column !== undefined ? { needsColumn: error.column } : {}) }
    }
    sent += batch.rows.length
    // Only the batch that was confirmed leaves; what was committed meanwhile stays.
    current = { ...((await loadWaitingRows(workflowId, stepId)) ?? current), attempts: 0, needs: undefined, needsColumn: undefined, retryAt: undefined }
    current = { ...current, batches: current.batches.filter((other) => other.batchId !== batch.batchId) }
    await save(current)
  }
  return { sent, remaining: 0 }
}
