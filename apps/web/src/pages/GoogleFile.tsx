/**
 * The file page (task 6.2 of add-condition-paths-tabs-and-google-files, design decision 11). A THIN renderer:
 * the decisions live in lib/googleFile.ts. The panel opens it with the extension id, a one-time code and the kind
 * of file. It loads Google's picker here (an extension must not load remote code), asks Google for its own
 * `drive.file` access in this page, keeps the access in memory only, and hands the picked file to the extension.
 *
 * It makes NO request to our server: no API client is imported and there is no `fetch` in this file.
 */

import { useState } from 'react'
import {
  DRIVE_FILE_SCOPE,
  GOOGLE_API_SCRIPT,
  GOOGLE_IDENTITY_SCRIPT,
  UNAVAILABLE_TEXT,
  chosenMessage,
  excelNote,
  parseGoogleFileParams,
  planGoogleFile,
  readGoogleConfig,
  sendChosen,
  type GoogleFileKind,
  type GoogleWebConfig,
} from '../lib/googleFile'

/** The few parts of Google's browser libraries used here. */
interface GoogleGlobals {
  accounts?: { oauth2: { initTokenClient(config: { client_id: string; scope: string; callback: (response: { access_token?: string; error?: string }) => void }): { requestAccessToken(): void } } }
  picker?: {
    ViewId: { SPREADSHEETS: string; DOCUMENTS: string }
    Action: { PICKED: string; CANCEL: string }
    DocsView: new (viewId: string) => { setSelectFolderEnabled(on: boolean): unknown }
    PickerBuilder: new () => {
      addView(view: unknown): unknown
      setOAuthToken(token: string): unknown
      setDeveloperKey(key: string): unknown
      setAppId(id: string): unknown
      setCallback(callback: (data: { action: string; docs?: Array<{ id?: unknown; name?: unknown; mimeType?: unknown }> }) => void): unknown
      build(): { setVisible(on: boolean): void }
    }
  }
}

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('Google’s script could not be loaded.'))
    document.head.append(script)
  })
}

async function loadGoogle(): Promise<GoogleGlobals> {
  await Promise.all([loadScript(GOOGLE_API_SCRIPT), loadScript(GOOGLE_IDENTITY_SCRIPT)])
  const gapi = (globalThis as unknown as { gapi?: { load(name: string, callback: () => void): void } }).gapi
  if (gapi === undefined) throw new Error('Google’s script could not be loaded.')
  await new Promise<void>((resolve) => gapi.load('picker', resolve))
  return (globalThis as unknown as { google: GoogleGlobals }).google
}

function requestToken(google: GoogleGlobals, config: GoogleWebConfig): Promise<string> {
  return new Promise((resolve, reject) => {
    if (google.accounts === undefined) {
      reject(new Error('Google’s sign-in could not be loaded.'))
      return
    }
    google.accounts.oauth2
      .initTokenClient({
        client_id: config.clientId,
        scope: DRIVE_FILE_SCOPE,
        callback: (response) => (response.access_token !== undefined ? resolve(response.access_token) : reject(new Error('Google did not give access.'))),
      })
      .requestAccessToken()
  })
}

function openPicker(google: GoogleGlobals, config: GoogleWebConfig, token: string, kind: GoogleFileKind): Promise<{ id?: unknown; name?: unknown; mimeType?: unknown } | null> {
  return new Promise((resolve) => {
    const picker = google.picker
    if (picker === undefined) {
      resolve(null)
      return
    }
    const view = new picker.DocsView(kind === 'sheet' ? picker.ViewId.SPREADSHEETS : picker.ViewId.DOCUMENTS)
    view.setSelectFolderEnabled(false)
    const builder = new picker.PickerBuilder()
    builder.addView(view)
    builder.setOAuthToken(token)
    builder.setDeveloperKey(config.apiKey)
    builder.setAppId(config.appId)
    builder.setCallback((data) => {
      if (data.action === picker.Action.PICKED) resolve(data.docs?.[0] ?? null)
      else if (data.action === picker.Action.CANCEL) resolve(null)
    })
    builder.build().setVisible(true)
  })
}

type View = { state: 'idle' } | { state: 'working' } | { state: 'sent'; name: string } | { state: 'error'; text: string }

export function GoogleFilePage() {
  const [plan] = useState(() =>
    planGoogleFile({
      params: parseGoogleFileParams(window.location.search),
      hasSendMessage: typeof globalThis.chrome?.runtime?.sendMessage === 'function',
      config: readGoogleConfig(import.meta.env as Record<string, unknown>),
    }),
  )
  const [view, setView] = useState<View>({ state: 'idle' })

  const choose = async (): Promise<void> => {
    if (plan.kind !== 'ready') return
    setView({ state: 'working' })
    try {
      const google = await loadGoogle()
      // The access stays in this function: it is handed to Google's picker and to nothing else.
      const token = await requestToken(google, plan.config)
      const picked = await openPicker(google, plan.config, token, plan.fileKind)
      if (picked === null) {
        setView({ state: 'idle' })
        return
      }
      const message = chosenMessage(plan.nonce, plan.fileKind, picked)
      if (message === null) {
        setView({ state: 'error', text: plan.fileKind === 'sheet' ? 'That is not a Google Sheet. Choose a Sheet.' : 'That is not a Google Doc. Choose a Doc.' })
        return
      }
      const outcome = await sendChosen(plan.extId, message, globalThis.chrome?.runtime as Parameters<typeof sendChosen>[2])
      setView(outcome.ok ? { state: 'sent', name: message.name } : { state: 'error', text: outcome.error })
    } catch (error) {
      setView({ state: 'error', text: error instanceof Error ? error.message : 'Something went wrong.' })
    }
  }

  return (
    <main className="page">
      <h1>Choose a Google file</h1>
      {plan.kind === 'unavailable' ? (
        <p className="notice notice--error" role="status">
          {UNAVAILABLE_TEXT[plan.reason]}
        </p>
      ) : (
        <>
          <p>
            WebChores adds rows to {plan.fileKind === 'sheet' ? 'a Google Sheet' : 'a Google Doc'} that you choose. It can use only the file you choose here and files it creates itself, and
            nothing you choose here goes to the WebChores server.
          </p>
          {view.state !== 'sent' && excelNote(plan.fileKind) !== null && <p className="muted">{excelNote(plan.fileKind)}</p>}
          {view.state !== 'sent' && (
            <button type="button" className="btn btn--primary" disabled={view.state === 'working'} onClick={() => void choose()}>
              {plan.fileKind === 'sheet' ? 'Choose a Sheet' : 'Choose a Doc'}
            </button>
          )}
          {view.state === 'sent' && (
            <p className="notice notice--ok" role="status">
              “{view.name}” is chosen. You can close this tab and go back to the panel.
            </p>
          )}
          {view.state === 'error' && (
            <p className="notice notice--error" role="alert">
              {view.text}
            </p>
          )}
        </>
      )}
    </main>
  )
}
