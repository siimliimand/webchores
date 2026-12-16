/**
 * What went wrong when adding rows to a Google file, and what to do about it
 * (design decision 14 of add-condition-paths-tabs-and-google-files). Pure.
 */
export type GoogleFailure =
  | 'retry-later' // no connection, 429, 5xx: tried again by alarm
  | 'sign-in-again' // 401: the cached token is dropped and tried once more, then "Connect again"
  | 'choose-another-file' // 403, 404, file in the bin, file full
  | 'column-missing' // the sheet's first row lacks a column; names it
  | 'sheet-gone' // the picked sheet was removed

export class GoogleWriteError extends Error {
  constructor(
    readonly failure: GoogleFailure,
    message: string,
    /** The column that is missing, for `column-missing`. */
    readonly column?: string,
  ) {
    super(message)
    this.name = 'GoogleWriteError'
  }
}

/** The failure for an HTTP answer. Never includes the answer's body: it may carry file content. */
export function failureForStatus(status: number): GoogleFailure {
  if (status === 401) return 'sign-in-again'
  if (status === 429 || status >= 500) return 'retry-later'
  return 'choose-another-file'
}

/** Minutes before the n-th retry by alarm: 1, 5, 30, then hourly. */
export function retryDelayMinutes(attempt: number): number {
  return [1, 5, 30][attempt] ?? 60
}
