import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import { parseRoute } from './router'
import { DOC_MIME, SHEET_MIME, chosenMessage, excelNote, parseGoogleFileParams, planGoogleFile, readGoogleConfig, sendChosen, type ExternalRuntime } from './googleFile'

const config = { clientId: 'c', apiKey: 'k', appId: 'a' }

describe('the file page (task 6.2)', () => {
  test('the route is public and its own', () => {
    expect(parseRoute('/google-file', '?ext=x')).toEqual({ kind: 'google-file' })
  })
  test('the link needs the extension, the code and the kind', () => {
    expect(parseGoogleFileParams('?ext=abc&nonce=n1&kind=sheet')).toEqual({ ext: 'abc', nonce: 'n1', kind: 'sheet' })
    expect(parseGoogleFileParams('?ext=abc&nonce=n1&kind=pdf').kind).toBeNull()
    expect(planGoogleFile({ params: parseGoogleFileParams('?ext=abc'), hasSendMessage: true, config })).toEqual({ kind: 'unavailable', reason: 'incomplete-link' })
  })
  test('outside Chrome, and without a Google setup, the page says so', () => {
    const params = parseGoogleFileParams('?ext=abc&nonce=n1&kind=doc')
    expect(planGoogleFile({ params, hasSendMessage: false, config })).toEqual({ kind: 'unavailable', reason: 'outside-chrome' })
    expect(planGoogleFile({ params, hasSendMessage: true, config: null })).toEqual({ kind: 'unavailable', reason: 'not-configured' })
    expect(planGoogleFile({ params, hasSendMessage: true, config })).toMatchObject({ kind: 'ready', fileKind: 'doc', extId: 'abc', nonce: 'n1' })
  })
  test('the setup needs all three values', () => {
    expect(readGoogleConfig({ VITE_GOOGLE_CLIENT_ID: 'c', VITE_GOOGLE_API_KEY: 'k', VITE_GOOGLE_APP_ID: 'a' })).toEqual(config)
    expect(readGoogleConfig({ VITE_GOOGLE_CLIENT_ID: 'c', VITE_GOOGLE_API_KEY: ' ' })).toBeNull()
  })
  test('only a file of the wanted kind is passed on', () => {
    expect(chosenMessage('n', 'sheet', { id: 'f1', name: 'Ads', mimeType: SHEET_MIME })).toEqual({ type: 'google-file-chosen', nonce: 'n', fileId: 'f1', name: 'Ads', mimeType: SHEET_MIME })
    expect(chosenMessage('n', 'sheet', { id: 'f1', mimeType: DOC_MIME })).toBeNull()
    expect(chosenMessage('n', 'doc', { id: '', mimeType: DOC_MIME })).toBeNull()
  })
  test('the answer of the extension is passed on, also a refusal and a missing extension', async () => {
    const message = chosenMessage('n', 'sheet', { id: 'f1', name: 'Ads', mimeType: SHEET_MIME })!
    const runtime = (reply: unknown, lastError?: { message: string }): ExternalRuntime => ({
      ...(lastError !== undefined ? { lastError } : {}),
      sendMessage: (_id, _message, callback) => callback(reply),
    })
    expect(await sendChosen('abc', message, runtime({ type: 'google-file-chosen-result', ok: true }))).toEqual({ ok: true })
    expect(await sendChosen('abc', message, runtime({ type: 'google-file-chosen-result', ok: false, error: 'Choose a Google Sheet.' }))).toEqual({ ok: false, error: 'Choose a Google Sheet.' })
    expect(await sendChosen('abc', message, runtime(undefined, { message: 'Could not establish connection.' }))).toEqual({ ok: false, error: 'Could not establish connection.' })
    expect(await sendChosen('abc', message, undefined)).toMatchObject({ ok: false })
  })
  test('the page never calls our server: no API client, no fetch, and the token goes only to Google', () => {
    for (const file of ['../pages/GoogleFile.tsx', './googleFile.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8')
      expect(source, file).not.toMatch(/\bfetch\s*\(/)
      expect(source, file).not.toMatch(/XMLHttpRequest|sendBeacon|WebSocket|EventSource/)
      expect(source, file).not.toMatch(/from ['"][^'"]*\/(api|authClient)['"]/)
      expect(source, file).not.toMatch(/localStorage|sessionStorage|indexedDB/)
    }
  })
})

describe('the Excel explanation (simplify-saving-data, 3.5)', () => {
  test('a Sheet is told that .xlsx files are not listed and how to turn one into a Sheet', () => {
    const text = excelNote('sheet') ?? ''
    expect(text).toContain('.xlsx')
    expect(text).toContain('not listed')
    expect(text).toContain('File')
    expect(text).toContain('Save as Google Sheets')
  })
  test('a Doc has no such note', () => {
    expect(excelNote('doc')).toBeNull()
  })
})
