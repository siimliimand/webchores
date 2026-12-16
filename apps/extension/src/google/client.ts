/**
 * The ONE module that may use Google's write addresses (task 7.5 of
 * add-condition-paths-tabs-and-google-files, design decision 10). A test fails
 * when another source file mentions them. Everything here works through two
 * injected seams, so tests run against a fake Google server and no token or row
 * ever touches a server of ours:
 *
 * - `fetch`: the network
 * - `auth`: Chrome's `identity.getAuthToken` (non-interactive in runs)
 */
import { GoogleWriteError, failureForStatus } from './errors'

export const SHEETS_API = 'https://sheets.googleapis.com/v4/spreadsheets'
export const DOCS_API = 'https://docs.googleapis.com/v1/documents'
export const DRIVE_API = 'https://www.googleapis.com/drive/v3/files'

export interface GoogleAuth {
  /** A cached access token for the `drive.file` scope; never interactive inside a run. */
  token(): Promise<string>
  /** Drops a token Google refused, so the next `token()` asks for a new one. */
  drop(token: string): Promise<void>
}

export interface GoogleDeps {
  fetch: typeof fetch
  auth: GoogleAuth
}

export interface GoogleAnswer<T = unknown> {
  status: number
  body: T
}

/**
 * One call. A 401 drops the token and tries once more; a lost connection is
 * `retry-later`. Errors never carry the answer's body.
 */
export async function callGoogle<T = unknown>(deps: GoogleDeps, method: 'GET' | 'POST', url: string, body?: unknown): Promise<GoogleAnswer<T>> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let token: string
    try {
      token = await deps.auth.token()
    } catch {
      // Not connected, or access withdrawn: only the user can fix it, with "Connect again".
      throw new GoogleWriteError('sign-in-again', 'Google access is not connected.')
    }
    let response: Response
    try {
      response = await deps.fetch(url, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
    } catch {
      throw new GoogleWriteError('retry-later', 'Google could not be reached.')
    }
    if (response.status === 401 && attempt === 0) {
      await deps.auth.drop(token)
      continue
    }
    const text = await response.text()
    let parsed: unknown = undefined
    try {
      parsed = text === '' ? undefined : JSON.parse(text)
    } catch {
      parsed = undefined
    }
    return { status: response.status, body: parsed as T }
  }
  throw new GoogleWriteError('sign-in-again', 'Google refused the sign-in; connect again.')
}

/** Throws the typed failure for a non-2xx answer. */
export function ensureOk(answer: GoogleAnswer, what: string): void {
  if (answer.status >= 200 && answer.status < 300) return
  throw new GoogleWriteError(failureForStatus(answer.status), `Google answered ${answer.status} when ${what}.`)
}

export const REVOKE_API = 'https://oauth2.googleapis.com/revoke'

/** Withdraws the extension's access at Google. True when Google took it back (or had none to take). */
export async function revokeToken(fetcher: typeof fetch, token: string): Promise<boolean> {
  try {
    const response = await fetcher(REVOKE_API, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `token=${encodeURIComponent(token)}` })
    return response.ok || response.status === 400
  } catch {
    return false
  }
}
