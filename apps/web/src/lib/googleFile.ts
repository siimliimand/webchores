/**
 * The file page's logic (task 6.2 of add-condition-paths-tabs-and-google-files, design decision 11).
 * The panel opens `/google-file?ext=<extension id>&nonce=<code>&kind=sheet|doc`. The page loads Google's
 * picker (an extension may not load remote code), asks Google for its OWN `drive.file` access in the page,
 * keeps that in memory and never sends it anywhere else, lets the person pick a Sheet or a Doc, and returns
 * `{ nonce, fileId, name, mimeType }` to the extension through `externally_connectable`.
 *
 * This page NEVER calls our server: nothing here imports the API client or uses `fetch`
 * (googleFile.test.ts pins that by reading the sources).
 *
 * Pure module: no react, no direct `chrome.*` access; the runtime arrives as a parameter.
 */

export type GoogleFileKind = 'sheet' | 'doc'

export const SHEET_MIME = 'application/vnd.google-apps.spreadsheet'
export const DOC_MIME = 'application/vnd.google-apps.document'
export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'

/** The scripts the page loads: the only third-party code on any page of the web app. */
export const GOOGLE_API_SCRIPT = 'https://apis.google.com/js/api.js'
export const GOOGLE_IDENTITY_SCRIPT = 'https://accounts.google.com/gsi/client'

export interface GoogleFileParams {
  ext: string | null
  nonce: string | null
  kind: GoogleFileKind | null
}

export function parseGoogleFileParams(search: string): GoogleFileParams {
  const params = new URLSearchParams(search)
  const read = (name: string): string | null => {
    const value = params.get(name)?.trim() ?? ''
    return value === '' ? null : value
  }
  const kind = read('kind')
  return { ext: read('ext'), nonce: read('nonce'), kind: kind === 'sheet' || kind === 'doc' ? kind : null }
}

/** What the Google client needs; set at build time. Without them the page says it is not set up. */
export interface GoogleWebConfig {
  clientId: string
  apiKey: string
  appId: string
}

export function readGoogleConfig(env: Record<string, unknown>): GoogleWebConfig | null {
  const clientId = typeof env.VITE_GOOGLE_CLIENT_ID === 'string' ? env.VITE_GOOGLE_CLIENT_ID.trim() : ''
  const apiKey = typeof env.VITE_GOOGLE_API_KEY === 'string' ? env.VITE_GOOGLE_API_KEY.trim() : ''
  const appId = typeof env.VITE_GOOGLE_APP_ID === 'string' ? env.VITE_GOOGLE_APP_ID.trim() : ''
  return clientId !== '' && apiKey !== '' && appId !== '' ? { clientId, apiKey, appId } : null
}

export type GoogleFilePlan =
  | { kind: 'ready'; extId: string; nonce: string; fileKind: GoogleFileKind; config: GoogleWebConfig }
  | { kind: 'unavailable'; reason: 'incomplete-link' | 'outside-chrome' | 'not-configured' }

export function planGoogleFile(input: { params: GoogleFileParams; hasSendMessage: boolean; config: GoogleWebConfig | null }): GoogleFilePlan {
  const { params } = input
  if (params.ext === null || params.nonce === null || params.kind === null) return { kind: 'unavailable', reason: 'incomplete-link' }
  if (!input.hasSendMessage) return { kind: 'unavailable', reason: 'outside-chrome' }
  if (input.config === null) return { kind: 'unavailable', reason: 'not-configured' }
  return { kind: 'ready', extId: params.ext, nonce: params.nonce, fileKind: params.kind, config: input.config }
}

export const UNAVAILABLE_TEXT: Record<'incomplete-link' | 'outside-chrome' | 'not-configured', string> = {
  'incomplete-link': 'This page is opened from the WebChores panel (“Choose a file”). The link you followed was incomplete.',
  'outside-chrome': 'Open this page in Chrome with WebChores installed: the file is passed to the extension.',
  'not-configured': 'Choosing Google files is not set up in this build.',
}

/**
 * Said before the user looks for a file: an Excel file in Drive is not a Google Sheet and is not listed. Only for a Sheet;
 * a Doc has no such question.
 */
export function excelNote(kind: GoogleFileKind): string | null {
  return kind === 'sheet'
    ? 'Excel files (.xlsx) are not listed here. To use one, open it in Google Drive and choose “File”, then “Save as Google Sheets”. The copy is a Google Sheet and can be chosen.'
    : null
}

export interface GoogleFileChosenMessage {
  type: 'google-file-chosen'
  nonce: string
  fileId: string
  name: string
  mimeType: string
}

/** The message for a picked document, or null when it is no Sheet/Doc of the wanted kind. */
export function chosenMessage(nonce: string, kind: GoogleFileKind, picked: { id?: unknown; name?: unknown; mimeType?: unknown }): GoogleFileChosenMessage | null {
  const wanted = kind === 'sheet' ? SHEET_MIME : DOC_MIME
  if (typeof picked.id !== 'string' || picked.id === '' || picked.mimeType !== wanted) return null
  return { type: 'google-file-chosen', nonce, fileId: picked.id, name: typeof picked.name === 'string' ? picked.name : '', mimeType: wanted }
}

export interface ExternalRuntime {
  readonly lastError?: { readonly message?: string }
  sendMessage(extensionId: string, message: GoogleFileChosenMessage, callback: (reply: unknown) => void): void
}

export type SendOutcome = { ok: true } | { ok: false; error: string }

/** One `chrome.runtime.sendMessage` wrapped so nothing throws; the extension's own sentence comes back on a refusal. */
export function sendChosen(extId: string, message: GoogleFileChosenMessage, runtime: ExternalRuntime | undefined): Promise<SendOutcome> {
  return new Promise((resolve) => {
    if (runtime === undefined) {
      resolve({ ok: false, error: 'WebChores is not reachable from this page.' })
      return
    }
    try {
      runtime.sendMessage(extId, message, (reply) => {
        if (runtime.lastError !== undefined) {
          resolve({ ok: false, error: runtime.lastError.message ?? 'WebChores is not reachable from this page.' })
          return
        }
        const answer = reply as { type?: unknown; ok?: unknown; error?: unknown } | null
        if (answer === null || typeof answer !== 'object' || answer.type !== 'google-file-chosen-result' || typeof answer.ok !== 'boolean') {
          resolve({ ok: false, error: 'WebChores gave no answer.' })
          return
        }
        resolve(answer.ok ? { ok: true } : { ok: false, error: typeof answer.error === 'string' ? answer.error : 'WebChores did not take the file.' })
      })
    } catch (error) {
      resolve({ ok: false, error: error instanceof Error ? error.message : 'WebChores is not reachable from this page.' })
    }
  })
}
