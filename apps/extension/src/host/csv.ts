/**
 * The CSV writer for collected data (add-workflow-memory task 3.2, the
 * `file-capture` requirements "Collected data is saved as a CSV file" and
 * "Page text cannot become a spreadsheet formula").
 *
 * - UTF-8 with a byte-order mark, so a spreadsheet program shows letters such
 *   as "õ" right without an import dialog.
 * - One header line, then one line per row; lines end with CRLF.
 * - A cell is quoted when it holds the separator, a quote, a line break, or
 *   starts or ends with a space; quotes inside are doubled.
 * - A cell that a spreadsheet would read as a formula (it starts with `=`,
 *   `+`, `-`, `@`, a tab or a carriage return) and is not a plain number gets
 *   a leading apostrophe, so it shows as text and nothing runs.
 */

export type CsvSeparator = 'comma' | 'semicolon'

const BOM = '﻿'

/** `-12.50`, `+3`, `1,5`, `.5`, `1e5`: text that is only a number is never a formula. */
const PLAIN_NUMBER = /^[+-]?(\d+([.,]\d+)?|[.,]\d+)([eE][+-]?\d+)?$/

/** True when a spreadsheet program could take the cell for a formula. */
export function isFormulaLike(cell: string): boolean {
  return /^[=+\-@\t\r]/.test(cell) && !PLAIN_NUMBER.test(cell)
}

/** The cell as it is written, before quoting: formulas are made text. */
export function protectCell(cell: string): string {
  return isFormulaLike(cell) ? `'${cell}` : cell
}

function quoteCell(cell: string, separator: string): string {
  const needsQuotes = cell.includes(separator) || /["\r\n]/.test(cell) || /^\s|\s$/.test(cell)
  return needsQuotes ? `"${cell.replace(/"/g, '""')}"` : cell
}

/** Writes the header and rows as CSV bytes (UTF-8 with a byte-order mark). */
export function writeCsv(columns: readonly string[], rows: readonly (readonly string[])[], separator: CsvSeparator = 'comma'): Uint8Array {
  const sep = separator === 'semicolon' ? ';' : ','
  const line = (cells: readonly string[]): string => cells.map((cell) => quoteCell(protectCell(cell), sep)).join(sep)
  const text = [line(columns), ...rows.map((row) => line(columns.map((_, index) => row[index] ?? '')))].join('\r\n') + '\r\n'
  return new TextEncoder().encode(BOM + text)
}
