// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import type { WorkflowDocument } from '@bwa/workflow-schema'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { saveGoogleChoice } from '../../../google/choice'
import { FakeGoogle } from '../../../google/fakeGoogle'
import type { GooglePanelDeps, GoogleUse } from '../../../google/panel'
import { GoogleDestinations, type DestinationsAccess } from './GoogleDestinations'
import { GoogleSection, type GoogleAccess } from './GoogleSection'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

let container: HTMLDivElement
let root: Root
let google: FakeGoogle
let token: string | null
let opened: string[]
let revoked: number

const deps = (): GooglePanelDeps => ({
  identity: {
    getAuthToken: async ({ interactive }) => {
      if (token === null && interactive) token = 'good'
      if (token === null) throw new Error('no')
      return { token }
    },
    removeCachedAuthToken: async () => {
      token = null
    },
  },
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/revoke')) {
      revoked += 1
      return new Response('{}', { status: 200 })
    }
    return google.fetch(input, init)
  }) as typeof fetch,
  extensionId: 'ext',
  webOrigin: 'https://webchores.com',
  openTab: async (url) => void opened.push(url),
  now: () => 1,
})

const doc = {
  id: 'wf', schema: '1.0', version: 1, name: 'Job ads', kind: 'fetch', permissions: { domains: ['a.example'], writes: false }, inputs: {},
  steps: [{ id: 's3', type: 'collect', values: { Title: '{{t}}' }, mode: 'append', saveAs: 'ads.csv', to: 'google_sheet' }],
} as unknown as WorkflowDocument

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++)
    await act(async () => {
      await Promise.resolve()
    })
}
const button = (text: string): HTMLButtonElement | undefined => [...container.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
const click = async (text: string): Promise<void> => {
  expect(button(text), `button "${text}"`).toBeDefined()
  await act(async () => {
    button(text)?.click()
  })
  await settle()
}

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  google = new FakeGoogle()
  token = null
  opened = []
  revoked = 0
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

describe('Settings: Google (task 6.6)', () => {
  const access = (uses: GoogleUse[] = [], enabled = true): GoogleAccess => ({ enabled: () => enabled, deps, uses: async () => uses })
  const render = async (a: GoogleAccess): Promise<void> => {
    act(() => root.render(<GoogleSection access={a} />))
    await settle()
  }

  test('a build without Google shows nothing', async () => {
    await render(access([], false))
    expect(container.innerHTML).toBe('')
  })

  test('not connected: it says what access is for, and connects only on the click', async () => {
    await render(access())
    expect(container.querySelector('[data-google-state]')?.textContent).toBe('Google is not connected.')
    expect(container.textContent).toContain('only for the files it creates')
    expect(token).toBeNull()
    await click('Connect Google')
    expect(container.querySelector('[data-google-state]')?.textContent).toBe('Google is connected.')
  })

  test('disconnecting names the workflows that use it first, then withdraws access', async () => {
    token = 'good'
    await render(access([{ workflowId: 'wf', name: 'Job ads', steps: [{ stepId: 's3', kind: 'google_sheet', saveAs: 'ads.csv' }] }]))
    await click('Disconnect Google')
    expect(container.querySelector('[data-google-confirm]')?.textContent).toContain('“Job ads”')
    expect(token).toBe('good')
    await click('Disconnect anyway')
    expect(revoked).toBe(1)
    expect(token).toBeNull()
    expect(container.querySelector('[data-google-state]')?.textContent).toBe('Google is not connected.')
  })

  test('with no workflow using it, disconnecting needs no question', async () => {
    token = 'good'
    await render(access())
    await click('Disconnect Google')
    expect(container.querySelector('[data-google-confirm]')).toBeNull()
    expect(revoked).toBe(1)
  })
})

describe('The workflow page: where the rows go (task 7.6)', () => {
  const access: DestinationsAccess = { enabled: () => true, deps, loadDoc: async () => doc }
  const render = async (a: DestinationsAccess = access): Promise<void> => {
    act(() => root.render(<GoogleDestinations workflowId="wf" version={1} access={a} />))
    await settle()
  }

  test('a workflow without a Google step, or a build without Google, shows nothing', async () => {
    await render({ ...access, loadDoc: async () => ({ ...doc, steps: [] }) as unknown as WorkflowDocument })
    expect(container.innerHTML).toBe('')
    await render({ ...access, enabled: () => false })
    expect(container.innerHTML).toBe('')
  })

  test('no file yet: it says rows wait, and the note says when rows are added', async () => {
    await render()
    expect(container.querySelector('[data-google-step="s3"]')?.textContent).toContain('No Google Sheet is chosen yet')
    expect(container.textContent).toContain('only after a run has succeeded')
  })

  test('"Create a new Google Sheet" connects first, creates the file and shows its name', async () => {
    await render()
    await click('Create a new Google Sheet')
    expect(token).toBe('good')
    expect(container.querySelector('[data-google-step="s3"]')?.textContent).toContain('Rows go to “Job ads”, sheet “Sheet1”')
  })

  test('"Choose a Google Sheet" opens the file page with the extension and a code', async () => {
    await render()
    await click('Choose a Google Sheet')
    const url = new URL(opened[0]!)
    expect(url.pathname).toBe('/google-file')
    expect(url.searchParams.get('kind')).toBe('sheet')
    expect(url.searchParams.get('nonce')).toMatch(/^[0-9a-f]{32}$/)
  })

  test('a chosen file shows its name and waiting rows, the sheet can be changed, and the choice can be forgotten', async () => {
    token = 'good'
    google.addSheet('sheet-file-123456', [['Title']], 'Ads')
    await saveGoogleChoice('wf', 's3', { kind: 'google_sheet', fileId: 'sheet-file-123456', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
    await render()
    expect(container.querySelector('[data-google-step="s3"]')?.textContent).toContain('Rows go to “Ads”')
    await click('Choose the sheet')
    expect(container.querySelector('[data-sheet-choice]')?.textContent).toContain('Sheet1')
    await click('Forget this file')
    expect(container.querySelector('[data-google-step="s3"]')?.textContent).toContain('No Google Sheet is chosen yet')
  })

  test('a refused consent is said and nothing is created', async () => {
    const refusing: DestinationsAccess = { ...access, deps: () => ({ ...deps(), identity: { getAuthToken: async () => { throw new Error('refused') }, removeCachedAuthToken: async () => {} } }) }
    await render(refusing)
    await click('Create a new Google Sheet')
    expect(container.querySelector('[data-google-note]')?.textContent).toContain('was not connected')
  })
})
