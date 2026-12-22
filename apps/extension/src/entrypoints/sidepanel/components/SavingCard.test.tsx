// @vitest-environment jsdom
/**
 * The "Save data" card (simplify-saving-data 4.3 to 4.5): where and which file, the ticks, the matching and the
 * example row, with real Google code over the fake Google server and the api mocked.
 */

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { BuilderResultReply, BuilderSavingView, BuilderSessionStatus } from '../../../lib/protocol'
import { MemoryDriver, setStorageDriver } from '../../../lib/storage'
import { FakeGoogle } from '../../../google/fakeGoogle'
import { loadDraftChoice, saveDraftChoice } from '../../../google/choice'
import { SavingCard, type SavingAccess } from './SavingCard'
import * as api from '../api'

vi.mock('../api', () => ({ builderSaving: vi.fn(), builderSuggestMatching: vi.fn() }))

let container: HTMLElement
let root: Root
let google: FakeGoogle
let opened: string[]
let consent: boolean
/** False until the person signs in to Google; true by default so most tests start connected. */
let signedIn: boolean
/** Like Chrome: the permission prompt answers only once per click, the live click being spent after it. */
let prompts: number

const reply = (session: BuilderSessionStatus | null = null): BuilderResultReply => ({ type: 'builder-result', request: 'builder-saving', ok: true, session })

const view = (extra: Partial<BuilderSavingView> = {}): BuilderSavingView => ({
  destination: 'new_sheet',
  name: '',
  values: [
    { id: 'title', column: 'title', kind: 'read', ticked: true },
    { id: 'price', column: 'price', kind: 'read', ticked: true },
    { id: 'page_url', column: 'URL', kind: 'address', ticked: false },
    { id: 'run_date', column: 'Date', kind: 'date', ticked: true },
  ],
  columns: ['title', 'price', 'Date'],
  perItem: false,
  changing: false,
  problem: null,
  example: [{ column: 'title', value: 'Lamp' }, { column: 'price', value: '19,90 €' }, { column: 'Date', value: '2026-12-17' }],
  ...extra,
})
const statusWith = (saving: BuilderSavingView): BuilderSessionStatus => ({ workflowId: 'wf', name: 'Lamps', status: 'pick', saving }) as unknown as BuilderSessionStatus

const access = (enabled = true): SavingAccess => ({
  enabled: () => enabled,
  deps: () => ({
    identity: {
      getAuthToken: async ({ interactive }) => {
        if (interactive) signedIn = true
        if (!signedIn) throw new Error('OAuth2 not granted or revoked.')
        return { token: 'good' }
      },
      removeCachedAuthToken: async () => {},
    },
    requestIdentity: async () => (prompts++ === 0 ? consent : false),
    fetch: google.fetch as typeof fetch,
    extensionId: 'ext',
    webOrigin: 'https://web.example',
    openTab: async (url) => void opened.push(url),
    now: () => Date.now(),
  }),
})

const run = async (action: () => Promise<BuilderResultReply | null>): Promise<void> => void (await action())

async function show(saving: BuilderSavingView, enabled = true): Promise<void> {
  await act(async () => {
    root.render(<SavingCard session={statusWith(saving)} busy={false} run={run} access={access(enabled)} />)
    await Promise.resolve()
  })
}
const press = async (selector: string): Promise<void> => {
  const element = container.querySelector<HTMLElement>(selector)
  expect(element, selector).not.toBeNull()
  prompts = 0
  await act(async () => {
    element?.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
  })
}
async function typeInto(selector: string, value: string): Promise<void> {
  const input = container.querySelector<HTMLInputElement>(selector)
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input?.dispatchEvent(new Event('input', { bubbles: true }))
    await Promise.resolve()
  })
}
const confirmButton = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>('[data-saving-confirm]') as HTMLButtonElement
const confirms = (): number => vi.mocked(api.builderSaving).mock.calls.filter(([action]) => action.do === 'confirm').length

beforeEach(() => {
  setStorageDriver(new MemoryDriver())
  google = new FakeGoogle()
  opened = []
  consent = true
  signedIn = true
  prompts = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.mocked(api.builderSaving).mockResolvedValue(reply())
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.clearAllMocks()
})

describe('where the values go', () => {
  test('a build without Google offers only the CSV file', async () => {
    await show(view({ destination: 'csv' }), false)
    expect(container.querySelector('[data-saving-where]')).toBeNull()
    expect(container.querySelector('[data-csv-only]')).not.toBeNull()
    expect(confirmButton().disabled).toBe(true)
    await typeInto('[data-saving-name]', 'prices')
    await show(view({ destination: 'csv', name: 'prices' }), false)
    expect(confirmButton().disabled).toBe(false)
    await press('[data-saving-confirm]')
    expect(confirms()).toBe(1)
  })

  test('with Google the four choices are shown, and the change goes to the session', async () => {
    await show(view())
    expect([...container.querySelectorAll('[data-saving-where] label')].map((label) => label.textContent)).toEqual([
      'A new Google Sheet', 'A Google Sheet I have', 'A Google Doc', 'A file in Downloads (CSV)',
    ])
    await press('[data-saving-where] input[value="csv"]')
    expect(api.builderSaving).toHaveBeenCalledWith({ do: 'set', patch: { destination: 'csv' } })
  })

  test('the card says one row for each run, shows an example row and when real rows are added', async () => {
    await show(view({ name: 'Lamp prices' }))
    expect(container.querySelector('[data-per-line]')?.textContent).toContain('for each run')
    expect([...container.querySelectorAll('[data-example-row] th')].map((cell) => cell.textContent)).toEqual(['title', 'price', 'Date'])
    expect([...container.querySelectorAll('[data-example-row] td')].map((cell) => cell.textContent)).toEqual(['Lamp', '19,90 €', '2026-12-17'])
    expect(container.querySelector('[data-example-row]')?.textContent).toContain('while the run goes on')
  })

  test('a value that is not ticked is left out of the choice, and the ticks go to the session', async () => {
    await show(view({ name: 'x' }))
    await press('[data-tick="page_url"]')
    expect(api.builderSaving).toHaveBeenCalledWith({ do: 'set', patch: { ticked: ['title', 'price', 'page_url', 'run_date'] } })
  })
})

describe('a new Sheet (4.5)', () => {
  test('it is made only when confirming, with the header, and the session confirms after it', async () => {
    await show(view({ name: 'Lamp prices' }))
    expect(google.files.size).toBe(0)
    await press('[data-saving-confirm]')
    expect([...google.files.values()].map((file) => (file.kind === 'sheet' ? file.tabs[0]!.rows : null))).toEqual([[['title', 'price', 'Date']]])
    expect((await loadDraftChoice('wf'))?.name).toBe('Lamp prices')
    expect(confirms()).toBe(1)
  })

  test('a cancelled card creates nothing', async () => {
    await show(view({ name: 'Lamp prices' }))
    await press('[data-saving-cancel]')
    expect(google.files.size).toBe(0)
    expect(api.builderSaving).toHaveBeenCalledWith({ do: 'close' })
  })

  test('a failed creation keeps the card and says so; trying again does not make two Sheets', async () => {
    await show(view({ name: 'Lamp prices' }))
    google.failNext(500, (url, method) => method === 'POST' && url.endsWith('/spreadsheets'))
    await press('[data-saving-confirm]')
    expect(container.querySelector('[data-saving-note]')?.textContent).toContain('could not be created')
    expect(confirms()).toBe(0)
    expect(google.files.size).toBe(0)
    await press('[data-saving-confirm]')
    await press('[data-saving-confirm]')
    expect(google.files.size).toBe(1)
  })

  test('a Google not yet connected is connected in the same click, the permission asked only once', async () => {
    signedIn = false
    await show(view({ name: 'Lamp prices' }))
    await press('[data-saving-confirm]')
    expect(container.querySelector('[data-saving-note]')).toBeNull()
    expect(google.files.size).toBe(1)
    expect(confirms()).toBe(1)
  })

  test('a Google not connected offers to connect it, and the offer goes once connected', async () => {
    signedIn = false
    await show(view({ name: 'Lamp prices' }))
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))))
    expect(container.querySelector('[data-google-connect-line]')?.textContent).toContain('Google is not connected.')
    await press('[data-saving-connect]')
    expect(signedIn).toBe(true)
    expect(container.querySelector('[data-google-connect-line]')).toBeNull()
    expect(google.files.size).toBe(0)
    expect(confirms()).toBe(0)
  })

  test('the CSV file needs no Google, so no offer to connect is shown', async () => {
    signedIn = false
    await show(view({ destination: 'csv', name: 'prices' }))
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 10))))
    expect(container.querySelector('[data-google-connect-line]')).toBeNull()
  })

  test('Google consent that is refused keeps the card, and a CSV file can be chosen instead', async () => {
    consent = false
    await show(view({ name: 'Lamp prices' }))
    await press('[data-saving-confirm]')
    expect(container.querySelector('[data-saving-note]')?.textContent).toContain('CSV file can be chosen instead')
    expect(google.files.size).toBe(0)
    expect(container.querySelector('[data-saving-name]')).not.toBeNull()
  })
})

describe('a filled cell may be replaced (7.5)', () => {
  test('only a Sheet I have offers it, per ticked value, and the choice goes to the session', async () => {
    await show(view({ destination: 'google_doc' }))
    expect(container.querySelector('[data-overwrite]')).toBeNull()
    await show(view({ destination: 'existing_sheet' }))
    expect(container.querySelectorAll('[data-overwrite]').length).toBe(3)
    await press('[data-overwrite="price"]')
    expect(api.builderSaving).toHaveBeenCalledWith({ do: 'set', patch: { overwrite: ['price'] } })
  })
})

describe('a Sheet I have (4.3, 4.4)', () => {
  const chosen = { kind: 'google_sheet' as const, fileId: 'sheet-1', name: 'Job ads', sheetId: 0, sheetTitle: 'Sheet1' }

  test('choosing opens the file page; with the page closed the card still asks for the file', async () => {
    await show(view({ destination: 'existing_sheet' }))
    expect(confirmButton().disabled).toBe(true)
    await press('[data-choose-file]')
    expect(opened).toHaveLength(1)
    expect(opened[0]).toContain('/google-file')
    expect(container.querySelector('[data-no-file]')?.textContent).toContain('No file was chosen yet')
    expect(confirmButton().disabled).toBe(true)
    expect(confirms()).toBe(0)
  })

  test('the Sheet\'s real names are shown, a match is suggested, and the example row uses them', async () => {
    google.addSheet('sheet-1', [['Nimi', 'Hind', 'Date', 'Märkus']], 'Job ads')
    await saveDraftChoice('wf', chosen)
    await show(view({ destination: 'existing_sheet' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    const select = (name: string) => container.querySelector<HTMLSelectElement>(`[data-match="${name}"]`)
    expect([...(select('price')?.options ?? [])].map((option) => option.textContent)).toEqual(['Choose a column', 'Nimi', 'Hind', 'Date', 'Märkus'])
    expect(select('Date')?.value).toBe('Date')
    expect(select('title')?.value).toBe('')
    expect(confirmButton().disabled).toBe(true)
  })

  for (const [name, rows, expected] of [
    ['empty', [], 'empty'],
    ['the same', [['title', 'price', 'Date']], 'same'],
    ['different', [['Nimi', 'Hind']], 'different'],
  ] as const) {
    test(`the card says the Sheet is ${name} (7.4)`, async () => {
      await saveDraftChoice('wf', chosen)
      google.addSheet('sheet-1', rows.map((row) => [...row]), 'Job ads')
      await show(view({ destination: 'existing_sheet' }))
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 30))
      })
      expect(container.querySelector('[data-sheet-verdict]')?.getAttribute('data-sheet-verdict')).toBe(expected)
    })
  }

  test('a different Sheet gets the missing names at the end of row 1, nothing else changed (7.4)', async () => {
    const sheet = google.addSheet('sheet-1', [['Nimi', 'title'], ['x', 'y']], 'Job ads')
    await saveDraftChoice('wf', chosen)
    await show(view({ destination: 'existing_sheet' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    await press('[data-add-names]')
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(sheet.tabs[0]!.rows).toEqual([['Nimi', 'title', 'price', 'Date'], ['x', 'y']])
  })

  test('nothing goes to the AI until "Let the AI suggest the matching" is pressed, and then only the names (7.4)', async () => {
    google.addSheet('sheet-1', [['Nimi', 'Hind']], 'Job ads')
    await saveDraftChoice('wf', chosen)
    vi.mocked(api.builderSuggestMatching).mockResolvedValue({ ok: true, matching: { title: 'Nimi', price: 'Hind' } })
    await show(view({ destination: 'existing_sheet' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(api.builderSuggestMatching).not.toHaveBeenCalled()
    expect(container.querySelector('[data-suggest-note]')?.textContent).toContain('not its title, its rows')
    await press('[data-suggest-matching]')
    expect(api.builderSuggestMatching).toHaveBeenCalledTimes(1)
    expect(api.builderSuggestMatching).toHaveBeenCalledWith(['Nimi', 'Hind'], ['title', 'price', 'Date'])
    expect(container.querySelector<HTMLSelectElement>('[data-match="title"]')?.value).toBe('Nimi')
    expect(container.querySelector('[data-suggested]')).not.toBeNull()
  })

  test('confirming waits for every ticked value to have its column, then goes', async () => {
    google.addSheet('sheet-1', [['Nimi', 'Hind', 'Date']], 'Job ads')
    await saveDraftChoice('wf', chosen)
    await show(view({ destination: 'existing_sheet' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    const pick = async (name: string, column: string): Promise<void> => {
      const select = container.querySelector<HTMLSelectElement>(`[data-match="${name}"]`)
      await act(async () => {
        if (select !== null) {
          select.value = column
          select.dispatchEvent(new Event('change', { bubbles: true }))
        }
        await Promise.resolve()
      })
    }
    await pick('price', 'Hind')
    expect(confirmButton().disabled).toBe(true)
    await pick('title', 'Hind')
    expect(container.querySelector('[data-twice]')).not.toBeNull()
    expect(confirmButton().disabled).toBe(true)
    await pick('title', 'Nimi')
    expect(confirmButton().disabled).toBe(false)
    expect((await loadDraftChoice('wf'))?.columns).toEqual({ price: 'Hind', title: 'Nimi', Date: 'Date' })
    expect([...container.querySelectorAll('[data-example-row] th')].map((cell) => cell.textContent)).toEqual(['Nimi', 'Hind', 'Date'])
    await press('[data-saving-confirm]')
    expect(confirms()).toBe(1)
    expect(google.sheet('sheet-1').tabs[0]!.rows).toEqual([['Nimi', 'Hind', 'Date']])
  })

  test('two columns with one name cannot be chosen, and the panel says so', async () => {
    google.addSheet('sheet-1', [['Price', 'Title', 'price']], 'Job ads')
    await saveDraftChoice('wf', chosen)
    await show(view({ destination: 'existing_sheet', columns: ['title', 'price'], values: view().values.map((value) => (value.id === 'run_date' ? { ...value, ticked: false } : value)) }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(container.querySelector('[data-unusable]')?.textContent).toContain('stands there twice')
    expect([...(container.querySelector<HTMLSelectElement>('[data-match="price"]')?.options ?? [])].map((option) => option.textContent)).toEqual(['Choose a column', 'Title'])
  })

  test('a Sheet with an empty first row needs no matching', async () => {
    google.addSheet('sheet-1', [], 'Job ads')
    await saveDraftChoice('wf', chosen)
    await show(view({ destination: 'existing_sheet' }))
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30))
    })
    expect(container.querySelector('[data-matching-empty]')).not.toBeNull()
    expect(confirmButton().disabled).toBe(false)
  })
})
