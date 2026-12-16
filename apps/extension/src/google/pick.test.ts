import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { loadGoogleChoice } from './choice'
import { FakeGoogle, fakeAuth } from './fakeGoogle'
import { DOC_MIME, GOOGLE_FILE_PATH, PICK_WINDOW_MS, SHEET_MIME, acceptPick, startPick } from './pick'

const WEB = 'https://webchores.com'
const PAGE = `${WEB}${GOOGLE_FILE_PATH}?ext=abc&nonce=x`
const SHEET = 'sheet-file-123456'
const DOC = 'doc-file-1234567'
let google: FakeGoogle
const NOW = 1_000_000

const accept = (message: unknown, sender: string | null = PAGE, now = NOW) => acceptPick(message, sender ?? undefined, { allowedOrigins: [WEB, 'http://localhost:5173'], now, google: { fetch: google.fetch as typeof fetch, auth: fakeAuth(google) } })
const chosen = (nonce: string, overrides: Record<string, unknown> = {}) => ({ type: 'google-file-chosen', nonce, fileId: SHEET, name: 'Ads', mimeType: SHEET_MIME, ...overrides })
const start = (kind: 'google_sheet' | 'google_doc' = 'google_sheet') => startPick({ workflowId: 'wf', stepId: 's5', kind, now: NOW, webOrigin: WEB, extensionId: 'abc' })

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  google = new FakeGoogle()
  google.addSheet(SHEET, [['Title']], 'Ads')
  google.addDoc(DOC)
})

describe('taking a picked file (task 6.3)', () => {
  test('the page address carries the extension and the code; the file is kept for its step after being opened', async () => {
    const { nonce, url } = await start()
    expect(new URL(url).pathname).toBe(GOOGLE_FILE_PATH)
    expect(new URL(url).searchParams.get('nonce')).toBe(nonce)
    const result = await accept(chosen(nonce))
    expect(result).toMatchObject({ ok: true, workflowId: 'wf', stepId: 's5', choice: { kind: 'google_sheet', fileId: SHEET, name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' } })
    expect(await loadGoogleChoice('wf', 's5')).toMatchObject({ fileId: SHEET })
  })
  test('a Doc is taken when the extension can open it', async () => {
    const { nonce } = await start('google_doc')
    expect(await accept(chosen(nonce, { fileId: DOC, mimeType: DOC_MIME }))).toMatchObject({ ok: true, choice: { kind: 'google_doc', fileId: DOC } })
  })
  test('from another page, another site, or no page: refused, and the code stays usable', async () => {
    const { nonce } = await start()
    for (const sender of [null, 'https://evil.example/google-file', `${WEB}/billing`, `${WEB}.evil.example/google-file`, 'not a url']) {
      expect(await accept(chosen(nonce), sender)).toMatchObject({ ok: false, reason: 'wrong-page' })
    }
    expect(await accept(chosen(nonce))).toMatchObject({ ok: true })
  })
  test('a missing, a wrong and a used code are refused', async () => {
    const { nonce } = await start()
    expect(await accept(chosen(''))).toMatchObject({ ok: false, reason: 'no-nonce' })
    expect(await accept({ type: 'google-file-chosen', fileId: SHEET, mimeType: SHEET_MIME })).toMatchObject({ ok: false, reason: 'no-nonce' })
    expect(await accept(chosen('0'.repeat(32)))).toMatchObject({ ok: false, reason: 'unknown-nonce' })
    expect(await accept(chosen(nonce))).toMatchObject({ ok: true })
    expect(await accept(chosen(nonce))).toMatchObject({ ok: false, reason: 'unknown-nonce' })
  })
  test('a choice after 10 minutes is refused, and used up', async () => {
    const { nonce } = await start()
    expect(await accept(chosen(nonce), PAGE, NOW + PICK_WINDOW_MS + 1)).toMatchObject({ ok: false, reason: 'too-old' })
    expect(await accept(chosen(nonce))).toMatchObject({ ok: false, reason: 'unknown-nonce' })
    const second = await start()
    expect(await accept(chosen(second.nonce), PAGE, NOW + PICK_WINDOW_MS)).toMatchObject({ ok: true })
  })
  test('the wrong file type, and a file that is no file id, are refused and nothing is kept', async () => {
    const wrongType = await start()
    expect(await accept(chosen(wrongType.nonce, { mimeType: DOC_MIME }))).toMatchObject({ ok: false, reason: 'wrong-type' })
    const wrongId = await start()
    expect(await accept(chosen(wrongId.nonce, { fileId: '../x' }))).toMatchObject({ ok: false, reason: 'bad-file' })
    expect(await loadGoogleChoice('wf', 's5')).toBeUndefined()
  })
  test('a file the extension cannot open (another account) is refused', async () => {
    const { nonce } = await start()
    expect(await accept(chosen(nonce, { fileId: 'not-there-123456' }))).toMatchObject({ ok: false, reason: 'cannot-open' })
    expect(await loadGoogleChoice('wf', 's5')).toBeUndefined()
  })
})
