import { beforeEach, describe, expect, test } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { importWorkflow } from '../lib/stores'
import { loadGoogleChoice } from './choice'
import { FakeGoogle } from './fakeGoogle'
import { chooseSheet, connect, createFor, destinationsOf, disconnect, googleStepsOf, isConnected, pickFor, workflowsUsingGoogle, type GooglePanelDeps } from './panel'
import { acceptPick, SHEET_MIME } from './pick'

let google: FakeGoogle
let opened: string[]
let tokenGiven: string | null
let removed: string[]
let revoked: string[]
let consentRefused = false

const deps = (): GooglePanelDeps => ({
  identity: {
    getAuthToken: async ({ interactive }) => {
      if (tokenGiven === null && interactive && !consentRefused) tokenGiven = 'good'
      if (tokenGiven === null) throw new Error('not signed in')
      return { token: tokenGiven }
    },
    removeCachedAuthToken: async ({ token }) => {
      removed.push(token)
      tokenGiven = null
    },
  },
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith('https://oauth2.googleapis.com/revoke')) {
      revoked.push(String(init?.body))
      return new Response('{}', { status: 200 })
    }
    return google.fetch(input, init)
  }) as typeof fetch,
  extensionId: 'ext',
  webOrigin: 'https://webchores.com',
  openTab: async (url) => void opened.push(url),
  now: () => 1000,
})

const doc = (to: 'google_sheet' | 'google_doc' | null = 'google_sheet'): WorkflowDocument =>
  ({
    id: 'wf_ads', schema: '1.0', version: 1, name: 'Ads', kind: 'fetch', permissions: { domains: ['shop.example'], writes: false }, inputs: {},
    steps: [
      { id: 's1', type: 'navigate', url: 'https://shop.example/list', expect: {} },
      { id: 's2', type: 'extract', target: { locators: ['css=h1'] }, set: 'title', expect: {} },
      { id: 's3', type: 'collect', values: { Title: '{{title}}' }, mode: 'append', saveAs: 'ads.csv', ...(to !== null ? { to } : {}) },
    ],
  }) as unknown as WorkflowDocument

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  google = new FakeGoogle()
  opened = []
  removed = []
  revoked = []
  tokenGiven = null
  consentRefused = false
})

describe('the panel and Google (tasks 6.6, 7.6)', () => {
  test('nothing asks for access until the user connects; a refused consent changes nothing', async () => {
    expect(await isConnected(deps())).toBe(false)
    consentRefused = true
    expect(await connect(deps())).toMatchObject({ ok: false })
    expect(await isConnected(deps())).toBe(false)
    consentRefused = false
    expect(await connect(deps())).toEqual({ ok: true })
    expect(await isConnected(deps())).toBe(true)
  })

  test('the steps that add rows to a Google file are found; a plain file step is not', () => {
    expect(googleStepsOf(doc())).toEqual([{ stepId: 's3', kind: 'google_sheet', saveAs: 'ads.csv' }])
    expect(googleStepsOf(doc(null))).toEqual([])
  })

  test('the workflows that use Google are named', async () => {
    await importWorkflow(doc())
    expect(await workflowsUsingGoogle()).toEqual([{ workflowId: 'wf_ads', name: 'Ads', steps: [{ stepId: 's3', kind: 'google_sheet', saveAs: 'ads.csv' }] }])
  })

  test('a new Sheet is created and kept for the step; the destination shows its name and no rows waiting', async () => {
    await connect(deps())
    const step = googleStepsOf(doc())[0]!
    const made = await createFor(deps(), 'wf_ads', step, 'Job ads')
    expect(made).toMatchObject({ ok: true, choice: { kind: 'google_sheet', name: 'Job ads', sheetTitle: 'Sheet1' } })
    expect(await loadGoogleChoice('wf_ads', 's3')).toMatchObject({ name: 'Job ads' })
    expect(await destinationsOf('wf_ads', doc())).toMatchObject([{ stepId: 's3', choice: { name: 'Job ads' }, waiting: 0 }])
  })

  test('a Doc is created for a Doc step', async () => {
    await connect(deps())
    const step = { stepId: 's3', kind: 'google_doc' as const, saveAs: 'notes' }
    expect(await createFor(deps(), 'wf_ads', step, 'Notes')).toMatchObject({ ok: true, choice: { kind: 'google_doc', name: 'Notes' } })
  })

  test('creating without access says so and keeps nothing', async () => {
    consentRefused = true
    expect(await createFor(deps(), 'wf_ads', googleStepsOf(doc())[0]!, 'Job ads')).toMatchObject({ ok: false })
    expect(await loadGoogleChoice('wf_ads', 's3')).toBeUndefined()
  })

  test('picking opens the file page with a code, and the file page\'s answer is kept for that step', async () => {
    await connect(deps())
    google.addSheet('sheet-file-123456', [['Title']], 'Job ads')
    await pickFor(deps(), 'wf_ads', googleStepsOf(doc())[0]!)
    const url = new URL(opened[0]!)
    expect(url.pathname).toBe('/google-file')
    expect(url.searchParams.get('ext')).toBe('ext')
    const result = await acceptPick({ type: 'google-file-chosen', nonce: url.searchParams.get('nonce'), fileId: 'sheet-file-123456', name: 'Job ads', mimeType: SHEET_MIME }, `${url.origin}${url.pathname}`, {
      allowedOrigins: ['https://webchores.com'],
      now: 2000,
      google: { fetch: google.fetch as typeof fetch, auth: { token: async () => 'good', drop: async () => {} } },
    })
    expect(result.ok).toBe(true)
    expect(await loadGoogleChoice('wf_ads', 's3')).toMatchObject({ fileId: 'sheet-file-123456' })
    await chooseSheet('wf_ads', 's3', { sheetId: 7, sheetTitle: '2026' })
    expect(await loadGoogleChoice('wf_ads', 's3')).toMatchObject({ sheetTitle: '2026', sheetId: 7 })
  })

  test('disconnecting withdraws access at Google, drops the token and waiting choices, and keeps the chosen file', async () => {
    await connect(deps())
    await createFor(deps(), 'wf_ads', googleStepsOf(doc())[0]!, 'Job ads')
    await pickFor(deps(), 'wf_ads', googleStepsOf(doc())[0]!)
    const nonce = new URL(opened[0]!).searchParams.get('nonce')
    const outcome = await disconnect(deps())
    expect(outcome.revoked).toBe(true)
    expect(revoked).toEqual(['token=good'])
    expect(removed).toEqual(['good'])
    expect(await isConnected(deps())).toBe(false)
    expect(await loadGoogleChoice('wf_ads', 's3')).toMatchObject({ name: 'Job ads' })
    // The waiting choice is gone: its answer finds nothing.
    const late = await acceptPick({ type: 'google-file-chosen', nonce, fileId: 'sheet-file-123456', name: 'x', mimeType: SHEET_MIME }, 'https://webchores.com/google-file', {
      allowedOrigins: ['https://webchores.com'], now: 2000, google: { fetch: google.fetch as typeof fetch, auth: { token: async () => 'good', drop: async () => {} } },
    })
    expect(late).toMatchObject({ ok: false, reason: 'unknown-nonce' })
  })

  test('disconnecting while not connected is harmless', async () => {
    expect(await disconnect(deps())).toEqual({ revoked: true })
  })
})

describe('review findings (task 8.2)', () => {
  test('after "Disconnect" nothing is sent until the user connects again, even if Google could not be reached', async () => {
    const { createGoogleSender } = await import('./sender')
    const { isDisconnected } = await import('./panel')
    await connect(deps())
    await disconnect({ ...deps(), fetch: (async () => { throw new Error('offline') }) as typeof fetch })
    expect(await isDisconnected()).toBe(true)
    let calls = 0
    const sender = createGoogleSender({ google: { fetch: (async () => { calls += 1; return new Response('{}') }) as typeof fetch, auth: { token: async () => 'good', drop: async () => {} } }, alarms: { create: () => {}, clear: async () => true } as never, now: () => new Date(), disconnected: isDisconnected })
    expect(await sender.sendStep('wf_ads', 's3')).toEqual({ sent: 0, remaining: -1 })
    expect(calls).toBe(0)
    await connect(deps())
    expect(await isDisconnected()).toBe(false)
  })

  test('two sends for one step at once add a batch once, and rows committed meanwhile are kept', async () => {
    const { createGoogleSender } = await import('./sender')
    const { googleWaitingKey } = await import('./waiting')
    const { saveGoogleChoice } = await import('./choice')
    const storage = (await import('../lib/storage')).getStorageDriver()
    google.addSheet('sheet-file-123456', [['Title']], 'Ads')
    await saveGoogleChoice('wf_ads', 's3', { kind: 'google_sheet', fileId: 'sheet-file-123456', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await storage.set(googleWaitingKey('wf_ads', 's3'), { kind: 'google_sheet', marker: 'webchores:wf_ads:s3', columns: ['Title'], numbers: [], attempts: 0, batches: [{ batchId: 'b1', rows: [{ Title: 'a' }] }] })
    const sender = createGoogleSender({ google: { fetch: google.fetch as typeof fetch, auth: { token: async () => 'good', drop: async () => {} } }, alarms: { create: () => {}, clear: async () => true } as never, now: () => new Date() })
    await Promise.all([sender.sendStep('wf_ads', 's3'), sender.sendStep('wf_ads', 's3')])
    expect(google.sheet('sheet-file-123456').tabs[0]!.rows).toEqual([['Title'], ['a']])
  })
})
