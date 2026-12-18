import { callGoogle, ensureOk, SHEETS_API, type GoogleDeps } from './client'
import { GoogleWriteError } from './errors'

/** The most rows in one batch (design decision 13). */
export const MAX_BATCH_ROWS = 500
/** Google's limit for the text of one cell. */
export const MAX_CELL_CHARS = 50_000

export interface SheetTarget {
  fileId: string
  sheetId: number
  /** The sheet's title (its tab), for reading row 1. */
  sheetTitle: string
}

export interface SheetBatch {
  /** Saved with the waiting rows BEFORE the first send; the content never changes after. */
  batchId: string
  /** Identifies the step: `webchores:<workflow>:<step>` (one metadata entry per step). */
  metadataKey: string
  columns: string[]
  rows: Array<Record<string, string>>
  /** Columns saved as numbers; every other value is text. */
  numbers: string[]
  /**
   * The user's matching: the step's column name to the Sheet's. Names that are not in it are used as they are.
   * It belongs to the device's choice, never to the document.
   */
  matching?: Record<string, string>
}

export type SheetAddResult = { added: number; alreadyThere: boolean; truncated: number }

/** The one cell: text as a string (never a formula), a number as a number when it reads as one. */
export function cellOf(value: string, asNumber: boolean): { userEnteredValue: { stringValue: string } | { numberValue: number } } {
  if (asNumber) {
    const n = Number(value.trim().replace(/\s/g, '').replace(',', '.'))
    if (value.trim() !== '' && Number.isFinite(n)) return { userEnteredValue: { numberValue: n } }
  }
  return { userEnteredValue: { stringValue: value } }
}

function clip(value: string, counter: { n: number }): string {
  if (value.length <= MAX_CELL_CHARS) return value
  counter.n += 1
  return value.slice(0, MAX_CELL_CHARS)
}

async function readFirstRow(deps: GoogleDeps, target: SheetTarget): Promise<string[]> {
  const range = encodeURIComponent(`'${target.sheetTitle.replace(/'/g, "''")}'!1:1`)
  const answer = await callGoogle<{ values?: string[][] }>(deps, 'GET', `${SHEETS_API}/${target.fileId}/values/${range}`)
  if (answer.status === 400 || answer.status === 404) {
    throw new GoogleWriteError(answer.status === 404 ? 'choose-another-file' : 'sheet-gone', 'The chosen sheet cannot be read; it may have been removed.')
  }
  ensureOk(answer, 'reading the first row')
  return (answer.body?.values?.[0] ?? []).map((cell) => String(cell))
}

/** Looks the step's metadata entry up: its batch id, or null when none exists yet. */
async function lookupBatch(deps: GoogleDeps, fileId: string, key: string): Promise<string | null> {
  const answer = await callGoogle<{ matchedDeveloperMetadata?: Array<{ developerMetadata?: { metadataValue?: string } }> }>(
    deps,
    'POST',
    `${SHEETS_API}/${fileId}/developerMetadata:search`,
    { dataFilters: [{ developerMetadataLookup: { metadataKey: key } }] },
  )
  ensureOk(answer, 'looking up the last batch')
  return answer.body?.matchedDeveloperMetadata?.[0]?.developerMetadata?.metadataValue ?? null
}

/**
 * Adds one batch at the end of the sheet, once. Row 1 is read first: an empty
 * sheet gets the header; otherwise every wanted column must be in it, and the
 * cells go in ITS order (other columns stay empty). The cells and the batch
 * marker go in one `batchUpdate`, which Google applies completely or not at all,
 * so a lost answer is settled by asking for the marker again.
 */
export async function addRowsToSheet(deps: GoogleDeps, target: SheetTarget, batch: SheetBatch): Promise<SheetAddResult> {
  if (batch.rows.length > MAX_BATCH_ROWS) throw new Error(`A batch holds at most ${MAX_BATCH_ROWS} rows.`)
  const header = await readFirstRow(deps, target)
  const existing = await lookupBatch(deps, target.fileId, batch.metadataKey)
  if (existing === batch.batchId) return { added: 0, alreadyThere: true, truncated: 0 }

  const empty = header.every((cell) => cell.trim() === '')
  // An empty sheet gets the step's own names; otherwise each value goes under the name it was matched to.
  const sheetNameOf = (column: string): string => (empty ? column : (batch.matching?.[column] ?? column))
  const order = empty ? batch.columns : header
  if (!empty) {
    const missing = batch.columns.map(sheetNameOf).find((name) => !header.includes(name))
    if (missing !== undefined) throw new GoogleWriteError('column-missing', `The first row of the sheet has no column "${missing}".`, missing)
  }
  const counter = { n: 0 }
  const asRow = (cells: Array<{ userEnteredValue: { stringValue: string } | { numberValue: number } }>) => ({ values: cells })
  const dataRows = batch.rows.map((row) =>
    asRow(
      order.map((name) => {
        const column = batch.columns.find((candidate) => sheetNameOf(candidate) === name)
        return column !== undefined ? cellOf(clip(row[column] ?? '', counter), batch.numbers.includes(column)) : { userEnteredValue: { stringValue: '' } }
      }),
    ),
  )
  const rows = empty ? [asRow(order.map((name) => ({ userEnteredValue: { stringValue: name } }))), ...dataRows] : dataRows
  const marker =
    existing === null
      ? { createDeveloperMetadata: { developerMetadata: { metadataKey: batch.metadataKey, metadataValue: batch.batchId, location: { spreadsheet: true }, visibility: 'DOCUMENT' } } }
      : { updateDeveloperMetadata: { dataFilters: [{ developerMetadataLookup: { metadataKey: batch.metadataKey } }], developerMetadata: { metadataValue: batch.batchId }, fields: 'metadataValue' } }
  const answer = await callGoogle(deps, 'POST', `${SHEETS_API}/${target.fileId}:batchUpdate`, {
    requests: [{ appendCells: { sheetId: target.sheetId, rows, fields: 'userEnteredValue' } }, marker],
  })
  if (answer.status === 400) {
    throw new GoogleWriteError('choose-another-file', 'Google refused the rows; the file may be full or the sheet removed.')
  }
  ensureOk(answer, 'adding the rows')
  return { added: batch.rows.length, alreadyThere: false, truncated: counter.n }
}
