import { getStorageDriver } from '../lib/storage'
import { callGoogle, ensureOk, SHEETS_API, type GoogleDeps } from './client'
import { GoogleWriteError, retryDelayMinutes, type GoogleFailure } from './errors'
import { loadGoogleChoice } from './choice'
import { cellOf, MAX_CELL_CHARS } from './sheet'

/**
 * Values for the cells of a Google Sheet, written while the run goes on
 * (add-nested-repeats-pauses-and-live-rows, design decision 5). The run hands
 * each value over as it is read; it waits here, in order, until it is written
 * into the row of its item. A filled cell is never changed, unless the user
 * allowed that column. Nothing is written by test runs, trials or building.
 */
export interface LiveCell {
  itemKey: string
  column: string
  value: string
}

export interface LiveCells {
  /** `webchores:<workflow>:<step>`; a row's marker adds `:<item key>`. */
  marker: string
  columns: string[]
  numbers: string[]
  /** Columns whose filled cells the newest value may replace. */
  overwrite: string[]
  /** The column that holds an item's key (the step's key), for finding a row the marker lost. */
  keyColumn?: string
  cells: LiveCell[]
  attempts: number
  retryAt?: string
  needs?: GoogleFailure
  needsColumn?: string
}

export const GOOGLE_LIVE_KEY_PREFIX = 'googleLive:'

export function googleLiveKey(workflowId: string, stepId: string): string {
  return `${GOOGLE_LIVE_KEY_PREFIX}${workflowId}:${stepId}`
}

export async function loadLiveCells(workflowId: string, stepId: string): Promise<LiveCells | undefined> {
  return getStorageDriver().get<LiveCells>(googleLiveKey(workflowId, stepId))
}

/** Puts new cells at the end of the step's queue; a newer value for the same cell replaces the older one that still waits. */
export async function enqueueLiveCells(workflowId: string, stepId: string, meta: Omit<LiveCells, 'cells' | 'attempts' | 'marker'>, cells: LiveCell[]): Promise<void> {
  const earlier = await loadLiveCells(workflowId, stepId)
  const kept = (earlier?.cells ?? []).filter((old) => !cells.some((cell) => cell.itemKey === old.itemKey && cell.column === old.column))
  await getStorageDriver().set(googleLiveKey(workflowId, stepId), {
    ...(earlier ?? { attempts: 0 }),
    ...meta,
    marker: `webchores:${workflowId}:${stepId}`,
    cells: [...kept, ...cells],
  } satisfies LiveCells)
}

function columnLetter(index: number): string {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rest = (n - 1) % 26
    out = String.fromCharCode(65 + rest) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

export interface LiveSummary {
  written: number
  /** Cells left as they were because they were filled already. */
  kept: number
  remaining: number
  failure?: GoogleFailure
  needsColumn?: string
}

const tabRange = (title: string, area: string): string => encodeURIComponent(`'${title.replace(/'/g, "''")}'!${area}`)

async function readValues(deps: GoogleDeps, fileId: string, title: string, area: string): Promise<string[][]> {
  const answer = await callGoogle<{ values?: unknown[][] }>(deps, 'GET', `${SHEETS_API}/${fileId}/values/${tabRange(title, area)}`)
  if (answer.status === 400 || answer.status === 404) {
    throw new GoogleWriteError(answer.status === 404 ? 'choose-another-file' : 'sheet-gone', 'The chosen sheet cannot be read; it may have been removed.')
  }
  ensureOk(answer, 'reading the sheet')
  return (answer.body?.values ?? []).map((row) => row.map((cell) => String(cell)))
}

/**
 * Writes the waiting cells, one item's row at a time, at most one write each `paceMs`.
 * A failure keeps what was not written; the next try is by alarm.
 */
export async function sendLiveCells(deps: GoogleDeps, workflowId: string, stepId: string, now: Date, pace: (ms: number) => Promise<void>, paceMs = 2000): Promise<LiveSummary> {
  const driver = getStorageDriver()
  const queue = await loadLiveCells(workflowId, stepId)
  if (queue === undefined || queue.cells.length === 0) return { written: 0, kept: 0, remaining: 0 }
  const save = async (next: LiveCells): Promise<void> => {
    if (next.cells.length === 0) await driver.remove(googleLiveKey(workflowId, stepId))
    else await driver.set(googleLiveKey(workflowId, stepId), next)
  }
  const choice = await loadGoogleChoice(workflowId, stepId)
  if (choice === undefined || choice.kind !== 'google_sheet' || choice.sheetId === undefined || choice.sheetTitle === undefined) {
    await save({ ...queue, needs: 'choose-another-file', retryAt: undefined })
    return { written: 0, kept: 0, remaining: queue.cells.length, failure: 'choose-another-file' }
  }
  const { fileId, sheetId, sheetTitle } = choice
  let written = 0
  let kept = 0
  try {
    // The header: an empty sheet gets the step's own names; otherwise each value goes under the name it was matched to.
    const header = (await readValues(deps, fileId, sheetTitle, '1:1'))[0] ?? []
    const empty = header.every((cell) => cell.trim() === '')
    const names = empty ? queue.columns : header
    const sheetNameOf = (column: string): string => (empty ? column : (choice.columns?.[column] ?? column))
    if (!empty) {
      const used = [...new Set(queue.cells.map((cell) => cell.column))]
      const missing = used.map(sheetNameOf).find((name) => !header.includes(name))
      if (missing !== undefined) throw new GoogleWriteError('column-missing', `The first row of the sheet has no column "${missing}".`, missing)
    }
    if (empty) {
      const answer = await callGoogle(deps, 'POST', `${SHEETS_API}/${fileId}:batchUpdate`, {
        requests: [{ updateCells: { start: { sheetId, rowIndex: 0, columnIndex: 0 }, rows: [{ values: names.map((name) => ({ userEnteredValue: { stringValue: name } })) }], fields: 'userEnteredValue' } }],
      })
      ensureOk(answer, 'writing the header')
    }
    const indexOf = (column: string): number => names.indexOf(sheetNameOf(column))
    // What the sheet holds now (one read for the whole send, kept up to date with what is written).
    const grid = await readValues(deps, fileId, sheetTitle, `A:${columnLetter(Math.max(names.length - 1, 0))}`)
    let nextRow = grid.length
    const keyIndex = queue.keyColumn !== undefined ? indexOf(queue.keyColumn) : -1

    let todo = [...queue.cells]
    while (todo.length > 0) {
      const itemKey = todo[0]!.itemKey
      const mine = todo.filter((cell) => cell.itemKey === itemKey)
      const metadataKey = `${queue.marker}:${itemKey}`
      // 1. The row this item started, found again wherever it moved; 2. a row with the item's key; 3. a new row.
      let row: number | null = null
      const found = await callGoogle<{ matchedDeveloperMetadata?: Array<{ developerMetadata?: { location?: { dimensionRange?: { startIndex?: number } } } }> }>(
        deps,
        'POST',
        `${SHEETS_API}/${fileId}/developerMetadata:search`,
        { dataFilters: [{ developerMetadataLookup: { metadataKey } }] },
      )
      ensureOk(found, 'looking up the item\'s row')
      const startIndex = found.body?.matchedDeveloperMetadata?.[0]?.developerMetadata?.location?.dimensionRange?.startIndex
      if (typeof startIndex === 'number') row = startIndex
      let isNew = false
      if (row === null && keyIndex >= 0) {
        const keyValue = mine.find((cell) => cell.column === queue.keyColumn)?.value
        if (keyValue !== undefined && keyValue !== '') {
          const at = grid.findIndex((line, i) => i > 0 && (line[keyIndex] ?? '') === keyValue)
          if (at > 0) row = at
        }
      }
      if (row === null) {
        row = Math.max(nextRow, 1)
        nextRow = row + 1
        isNew = true
      }
      const current = grid[row] ?? []
      const requests: Array<Record<string, unknown>> = []
      let rowKept = 0
      const clipped = (value: string): string => (value.length > MAX_CELL_CHARS ? value.slice(0, MAX_CELL_CHARS) : value)
      for (const cell of mine) {
        const index = indexOf(cell.column)
        if (index < 0) continue
        const filled = (current[index] ?? '') !== ''
        if (filled && !queue.overwrite.includes(cell.column)) {
          rowKept += 1
          continue
        }
        requests.push({ updateCells: { start: { sheetId, rowIndex: row, columnIndex: index }, rows: [{ values: [cellOf(clipped(cell.value), queue.numbers.includes(cell.column))] }], fields: 'userEnteredValue' } })
        const line = (grid[row] ??= [])
        while (line.length <= index) line.push('')
        line[index] = cell.value
      }
      if (isNew) {
        requests.push({ createDeveloperMetadata: { developerMetadata: { metadataKey, metadataValue: itemKey, location: { dimensionRange: { sheetId, dimension: 'ROWS', startIndex: row, endIndex: row + 1 } }, visibility: 'DOCUMENT' } } })
      }
      if (requests.length > 0) {
        const answer = await callGoogle(deps, 'POST', `${SHEETS_API}/${fileId}:batchUpdate`, { requests })
        if (answer.status === 400) throw new GoogleWriteError('choose-another-file', 'Google refused the values; the file may be full or the sheet removed.')
        ensureOk(answer, 'writing the values')
      }
      written += mine.length - rowKept
      kept += rowKept
      // Only what Google confirmed leaves the queue; what was handed over meanwhile stays.
      const latest = (await loadLiveCells(workflowId, stepId)) ?? queue
      const done = new Set(mine)
      const sent = new Set(mine.map((cell) => `${cell.itemKey}\u0000${cell.column}\u0000${cell.value}`))
      const rest = latest.cells.filter((cell) => !sent.has(`${cell.itemKey}\u0000${cell.column}\u0000${cell.value}`))
      await save({ ...latest, cells: rest, attempts: 0, needs: undefined, needsColumn: undefined, retryAt: undefined })
      todo = todo.filter((cell) => !done.has(cell))
      if (todo.length > 0 && requests.length > 0) await pace(paceMs)
    }
  } catch (error) {
    if (!(error instanceof GoogleWriteError)) throw error
    const latest = (await loadLiveCells(workflowId, stepId)) ?? queue
    const retry = error.failure === 'retry-later'
    const next: LiveCells = {
      ...latest,
      attempts: latest.attempts + 1,
      needs: retry ? undefined : error.failure,
      needsColumn: error.column,
      retryAt: retry ? new Date(now.getTime() + retryDelayMinutes(latest.attempts) * 60_000).toISOString() : undefined,
    }
    await save(next)
    return { written, kept, remaining: next.cells.length, failure: error.failure, ...(error.column !== undefined ? { needsColumn: error.column } : {}) }
  }
  return { written, kept, remaining: (await loadLiveCells(workflowId, stepId))?.cells.length ?? 0 }
}
