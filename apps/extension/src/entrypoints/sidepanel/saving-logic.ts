/**
 * The words and the matching rules of the "Save data" card (simplify-saving-data). Pure: strings and names in,
 * strings and names out. The Sheet's column names pass through here but go nowhere else.
 */

import { duplicateColumns, plainName, suggestColumns } from '../../google/columns'
import type { BuilderSavingDestination } from '../../lib/protocol'

export const SAVE_DATA_LABEL = 'Save data'
export const CHANGE_SAVING_LABEL = 'Change what is saved'

export const NOTHING_READ_NOTE = 'So far only the address and the date can be saved. To save more, point at a value and read it.'

export function unsavedNote(names: readonly string[]): string {
  if (names.length === 0) return ''
  const list = names.map((name) => `“${name}”`).join(', ')
  return names.length === 1 ? `${list} is not saved yet.` : `${list} are not saved yet.`
}

export const DESTINATION_LABELS: Record<BuilderSavingDestination, string> = {
  new_sheet: 'A new Google Sheet',
  existing_sheet: 'A Google Sheet I have',
  google_doc: 'A Google Doc',
  csv: 'A file in Downloads (CSV)',
}

export const WHEN_REAL_ROWS =
  'This is only an example. Real rows are written while the run goes on (a Sheet) or after it has succeeded (a Doc or a CSV file), never while you build the workflow or in a test. A filled cell of a Sheet is kept unless you allowed that column to be replaced.'

export function perLine(perItem: boolean): string {
  return perItem ? 'One row is saved for each item.' : 'One row is saved for each run, also when the values are the same as before.'
}

export const CHOOSE_FIRST = 'Choose the file first.'
export const CSV_ONLY_NOTE = 'This build of WebChores has no Google files, so the values go to a CSV file in Downloads.'
export const NEW_SHEET_NOTE = 'The Sheet is made when you confirm. It stays in your Drive if you remove this step later.'
export const CLOSED_PAGE_NOTE = 'No file was chosen yet. Choose one on the page that opened, or close this and choose again.'

/** How the user's matching stands against a Sheet's first row. */
export interface MatchingState {
  /** The Sheet's column for each value; missing: not matched. */
  matching: Record<string, string>
  /** Values that have no column and are not left out. */
  open: string[]
  /** Columns two values go to. */
  twice: string[]
  /** Names that stand twice in the Sheet's first row: those cannot be chosen. */
  unusable: string[]
}

/**
 * The matching to start from: what was kept if it still fits the Sheet, else a suggestion by name. An empty first
 * row needs no matching (the Sheet gets the step's names).
 */
export function startMatching(values: readonly string[], header: readonly string[], kept: Readonly<Record<string, string>> = {}): Record<string, string> {
  const named = header.filter((name) => name.trim() !== '')
  if (named.length === 0) return {}
  const suggested = suggestColumns(values, named)
  const out: Record<string, string> = {}
  for (const { value, column } of suggested) {
    const old = kept[value]
    if (old !== undefined && named.includes(old)) out[value] = old
    else if (column !== null) out[value] = column
  }
  return out
}

/** `left`: values the user left out; they need no column. */
export function matchingState(values: readonly string[], header: readonly string[], matching: Readonly<Record<string, string>>, left: readonly string[] = []): MatchingState {
  const unusable = duplicateColumns(header)
  const bad = new Set(unusable.map(plainName))
  const wanted = values.filter((value) => !left.includes(value))
  const open = wanted.filter((value) => matching[value] === undefined || bad.has(plainName(matching[value]!)) || !header.includes(matching[value]!))
  const seen = new Map<string, number>()
  for (const value of wanted) {
    const column = matching[value]
    if (column !== undefined) seen.set(column, (seen.get(column) ?? 0) + 1)
  }
  return { matching: Object.fromEntries(Object.entries(matching).filter(([value]) => wanted.includes(value))), open, twice: [...seen].filter(([, n]) => n > 1).map(([column]) => column), unusable }
}

export function matchingReady(state: MatchingState): boolean {
  return state.open.length === 0 && state.twice.length === 0
}

/** What the Sheet's first row says about the step's column names: nothing there, the same names, or others. */
export function sheetVerdict(values: readonly string[], header: readonly string[]): 'empty' | 'same' | 'different' {
  const named = header.filter((name) => name.trim() !== '')
  if (named.length === 0) return 'empty'
  const same = values.length === named.length && values.every((value, at) => plainName(value) === plainName(named[at]!))
  return same ? 'same' : 'different'
}

export const VERDICT_NOTES = {
  empty: 'The Sheet is empty. Its first row gets these names when you confirm.',
  same: 'The Sheet already has these column names. Nothing in it is changed.',
  different: 'The Sheet has other column names. Match them, add these names at the end of its first row, or choose another file.',
} as const

export const SUGGEST_MATCHING_LABEL = 'Let the AI suggest the matching'
export const SUGGEST_MATCHING_NOTE =
  'Pressing this sends the Sheet\'s column names (not its title, its rows or anything else in it), the names above and your instruction to the AI. You can change the answer before it is used.'

export function unusableNote(unusable: readonly string[]): string {
  return unusable.length === 0 ? '' : `The name ${unusable.map((name) => `“${name}”`).join(', ')} stands there twice, so it cannot be chosen. Rename one of them in the Sheet and read the names again.`
}

export function missingColumnNote(value: string): string {
  return `No column fits “${value}”. Leave it out, or add the column in the Sheet and read the names again.`
}
