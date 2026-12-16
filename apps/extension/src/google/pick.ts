import { getStorageDriver } from '../lib/storage'
import type { GoogleDeps } from './client'
import { saveGoogleChoice, type GoogleChoice } from './choice'
import { GoogleWriteError } from './errors'
import { checkDoc, describeSheet } from './files'

/**
 * Taking the file the user picked on our web page (task 6.3 of
 * add-condition-paths-tabs-and-google-files, design decision 11). The page
 * `/google-file` shows Google's picker and answers through `externally_connectable`.
 * The extension accepts the answer only when
 *  - it comes from that page of our own web app,
 *  - it carries the nonce of a choice the user started in the panel,
 *  - the nonce is at most 10 minutes old and not used before,
 *  - the file is a Sheet or a Doc, and
 *  - the extension can open it with its OWN access (a wrong account or file shows up here, not in a run).
 */

export const GOOGLE_FILE_PATH = '/google-file'
export const PICK_WINDOW_MS = 10 * 60 * 1000
export const SHEET_MIME = 'application/vnd.google-apps.spreadsheet'
export const DOC_MIME = 'application/vnd.google-apps.document'

const PICK_KEY_PREFIX = 'googlePick:'
const PICK_INDEX_KEY = 'googlePicks'
const FILE_ID = /^[A-Za-z0-9_-]{10,200}$/

/** A choice the user started in the panel and that waits for the page's answer. */
export interface PendingPick {
  nonce: string
  workflowId: string
  stepId: string
  kind: 'google_sheet' | 'google_doc'
  startedAt: number
}

/** What the page sends (restated in apps/web/src/lib/googleFile.ts: the apps do not import each other). */
export interface GoogleFileChosenMessage {
  type: 'google-file-chosen'
  nonce: string
  fileId: string
  name: string
  mimeType: string
}

export type PickResult = { ok: true; choice: GoogleChoice; workflowId: string; stepId: string } | { ok: false; reason: PickRefusal; message: string }

export type PickRefusal = 'wrong-page' | 'no-nonce' | 'unknown-nonce' | 'too-old' | 'wrong-type' | 'bad-file' | 'cannot-open'

function nonceValue(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** Starts a choice: remembers the nonce, returns the page's address for the panel to open. */
export async function startPick(input: { workflowId: string; stepId: string; kind: PendingPick['kind']; now: number; webOrigin: string; extensionId: string }): Promise<{ nonce: string; url: string }> {
  const nonce = nonceValue()
  const pending: PendingPick = { nonce, workflowId: input.workflowId, stepId: input.stepId, kind: input.kind, startedAt: input.now }
  const driver = getStorageDriver()
  await driver.set(`${PICK_KEY_PREFIX}${nonce}`, pending)
  // The list of waiting choices, so they can be dropped on a disconnect; choices past their time are dropped here.
  const index = (await driver.get<string[]>(PICK_INDEX_KEY)) ?? []
  const alive: string[] = []
  for (const other of index) {
    const waiting = await driver.get<PendingPick>(`${PICK_KEY_PREFIX}${other}`)
    if (waiting !== undefined && input.now - waiting.startedAt <= PICK_WINDOW_MS) alive.push(other)
    else await driver.remove(`${PICK_KEY_PREFIX}${other}`)
  }
  await driver.set(PICK_INDEX_KEY, [...alive, nonce])
  const url = new URL(GOOGLE_FILE_PATH, input.webOrigin)
  url.searchParams.set('ext', input.extensionId)
  url.searchParams.set('nonce', nonce)
  url.searchParams.set('kind', input.kind === 'google_sheet' ? 'sheet' : 'doc')
  return { nonce, url: url.toString() }
}

/** Drops every choice that still waits for the file page's answer. */
export async function dropPendingPicks(): Promise<void> {
  const driver = getStorageDriver()
  for (const nonce of (await driver.get<string[]>(PICK_INDEX_KEY)) ?? []) await driver.remove(`${PICK_KEY_PREFIX}${nonce}`)
  await driver.remove(PICK_INDEX_KEY)
}

export interface AcceptDeps {
  /** The origins of our own web app (the production one and the development ones). */
  allowedOrigins: readonly string[]
  now: number
  google: GoogleDeps
}

function refuse(reason: PickRefusal, message: string): PickResult {
  return { ok: false, reason, message }
}

/** True when the message came from `/google-file` of our own web app. */
export function isOurPickerPage(senderUrl: string | undefined, allowedOrigins: readonly string[]): boolean {
  if (senderUrl === undefined) return false
  try {
    const url = new URL(senderUrl)
    return allowedOrigins.includes(url.origin) && url.pathname === GOOGLE_FILE_PATH
  } catch {
    return false
  }
}

export function isFileChosenMessage(value: unknown): value is GoogleFileChosenMessage {
  if (typeof value !== 'object' || value === null) return false
  const message = value as Record<string, unknown>
  return message.type === 'google-file-chosen'
}

/** Checks a picked file and keeps it for its step; the nonce is used up whatever the outcome. */
export async function acceptPick(message: unknown, senderUrl: string | undefined, deps: AcceptDeps): Promise<PickResult> {
  if (!isOurPickerPage(senderUrl, deps.allowedOrigins)) return refuse('wrong-page', 'The answer did not come from the file page of WebChores.')
  if (!isFileChosenMessage(message)) return refuse('bad-file', 'The answer is not a chosen file.')
  const nonce = typeof message.nonce === 'string' ? message.nonce : ''
  if (nonce === '') return refuse('no-nonce', 'The answer has no code from the panel.')
  const driver = getStorageDriver()
  const pending = await driver.get<PendingPick>(`${PICK_KEY_PREFIX}${nonce}`)
  if (pending === undefined) return refuse('unknown-nonce', 'No choice is waiting for this answer, or it was used already.')
  // Used up at once: a second answer with the same code finds nothing.
  await driver.remove(`${PICK_KEY_PREFIX}${nonce}`)
  if (deps.now - pending.startedAt > PICK_WINDOW_MS) return refuse('too-old', 'The choice took more than 10 minutes. Start it again from the panel.')
  const wanted = pending.kind === 'google_sheet' ? SHEET_MIME : DOC_MIME
  if (message.mimeType !== wanted) return refuse('wrong-type', pending.kind === 'google_sheet' ? 'Choose a Google Sheet.' : 'Choose a Google Doc.')
  if (typeof message.fileId !== 'string' || !FILE_ID.test(message.fileId)) return refuse('bad-file', 'The file could not be identified.')
  try {
    let choice: GoogleChoice
    if (pending.kind === 'google_sheet') {
      const info = await describeSheet(deps.google, message.fileId)
      const first = info.tabs[0]
      choice = { kind: 'google_sheet', fileId: message.fileId, name: info.name !== '' ? info.name : String(message.name ?? ''), ...(first !== undefined ? { sheetId: first.sheetId, sheetTitle: first.title } : {}) }
    } else {
      await checkDoc(deps.google, message.fileId)
      choice = { kind: 'google_doc', fileId: message.fileId, name: String(message.name ?? '') }
    }
    await saveGoogleChoice(pending.workflowId, pending.stepId, choice)
    return { ok: true, choice, workflowId: pending.workflowId, stepId: pending.stepId }
  } catch (error) {
    if (error instanceof GoogleWriteError) return refuse('cannot-open', 'WebChores cannot open that file with the connected Google account. Choose it again, or check the account.')
    return refuse('cannot-open', 'The file could not be opened.')
  }
}
