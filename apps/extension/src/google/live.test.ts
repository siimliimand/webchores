import { beforeEach, describe, expect, test } from 'vitest'
import { MemoryDriver, setStorageDriver } from '../lib/storage'
import { FakeGoogle, fakeAuth } from './fakeGoogle'
import { enqueueLiveCells, loadLiveCells, sendLiveCells } from './live'
import { saveGoogleChoice } from './choice'

let google: FakeGoogle
const NOW = new Date('2026-12-18T10:00:00Z')
const deps = () => ({ fetch: google.fetch as typeof fetch, auth: fakeAuth(google) })
const paces: number[] = []
const send = () => sendLiveCells(deps(), 'wf', 'save', NOW, async (ms) => void paces.push(ms))
const meta = (extra: Record<string, unknown> = {}) => ({ columns: ['url', 'title', 'price'], numbers: ['price'], overwrite: [] as string[], keyColumn: 'url', ...extra })
const rows = (): unknown[][] => google.sheet('s1').tabs[0]!.rows

beforeEach(async () => {
  google = new FakeGoogle()
  setStorageDriver(new MemoryDriver())
  paces.length = 0
  await saveGoogleChoice('wf', 'save', { kind: 'google_sheet', fileId: 's1', name: 'Ads', sheetId: 0, sheetTitle: 'Sheet1' })
})

describe('cells written while the run goes on (6.2)', () => {
  test('an empty sheet gets its header; a title and then a price read later fill one row', async () => {
    google.addSheet('s1')
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'url', value: 'https://x/1' }, { itemKey: 'a1', column: 'title', value: 'Bike' }])
    await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['https://x/1', 'Bike']])
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'price', value: '1 299,00' }])
    await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['https://x/1', 'Bike', 1299]])
    expect(await loadLiveCells('wf', 'save')).toBeUndefined()
  })

  test('the row is found again after the user sorted the sheet', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'title', value: 'Bike' }, { itemKey: 'a2', column: 'title', value: 'Car' }])
    await send()
    google.moveRow('s1', 2, 1) // Car is above Bike now
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'price', value: '10' }])
    await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['', 'Car'], ['', 'Bike', 10]])
  })

  test('a row the user typed with the item\'s key is used, and a filled cell is kept', async () => {
    google.addSheet('s1', [['url', 'title', 'price'], ['https://x/1', 'called', '']])
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'url', value: 'https://x/1' }, { itemKey: 'a1', column: 'title', value: 'Bike' }, { itemKey: 'a1', column: 'price', value: '5' }])
    const result = await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['https://x/1', 'called', 5]])
    expect(result.kept).toBe(2) // url and title were filled
  })

  test('a column the user allowed is overwritten', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    await enqueueLiveCells('wf', 'save', meta({ overwrite: ['price'] }), [{ itemKey: 'a1', column: 'price', value: '5' }])
    await send()
    await enqueueLiveCells('wf', 'save', meta({ overwrite: ['price'] }), [{ itemKey: 'a1', column: 'price', value: '7' }, { itemKey: 'a1', column: 'title', value: 'Bike' }])
    await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['', 'Bike', 7]])
  })

  test('a lost answer is settled on the next try without a second row', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'title', value: 'Bike' }])
    google.loseNextAnswer()
    const first = await send()
    expect(first.failure).toBe('retry-later')
    expect((await loadLiveCells('wf', 'save'))?.cells).toHaveLength(1)
    await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['', 'Bike']])
  })

  test('a missing column is named and the cells wait', async () => {
    google.addSheet('s1', [['url', 'title']])
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'a1', column: 'price', value: '1' }])
    const result = await send()
    expect(result).toMatchObject({ failure: 'column-missing', needsColumn: 'price' })
    expect((await loadLiveCells('wf', 'save'))?.cells).toHaveLength(1)
  })

  test('items are written one write each with a 2 s pace between them; 429 backs off', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    const cells = Array.from({ length: 4 }, (_, i) => ({ itemKey: `a${i}`, column: 'title', value: `t${i}` }))
    await enqueueLiveCells('wf', 'save', meta(), cells)
    await send()
    expect(paces).toEqual([2000, 2000, 2000])
    expect(rows()).toHaveLength(5)
    await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: 'z', column: 'title', value: 'z' }])
    google.failNext(429, (url, method) => method === 'POST' && url.endsWith(':batchUpdate'))
    const slow = await send()
    expect(slow.failure).toBe('retry-later')
    expect((await loadLiveCells('wf', 'save'))?.retryAt).toBeDefined()
  })
})

describe('many items and offline (6.3)', () => {
  test('60 items in a minute: all written, one write per item, paced', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    const cells = Array.from({ length: 60 }, (_, i) => ({ itemKey: `a${i}`, column: 'title', value: `t${i}` }))
    await enqueueLiveCells('wf', 'save', meta(), cells)
    const result = await send()
    expect(result).toMatchObject({ written: 60, remaining: 0 })
    expect(rows()).toHaveLength(61)
    expect(paces).toHaveLength(59)
    expect(rows().slice(1).map((r) => r[1])).toEqual(cells.map((c) => c.value))
  })

  test('15 minutes offline: cells keep their order and nothing is lost or doubled', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    google.validTokens.clear()
    for (let i = 0; i < 3; i++) {
      await enqueueLiveCells('wf', 'save', meta(), [{ itemKey: `a${i}`, column: 'title', value: `t${i}` }])
      const result = await sendLiveCells({ fetch: (async () => { throw new TypeError('offline') }) as typeof fetch, auth: fakeAuth(google) }, 'wf', 'save', NOW, async () => undefined)
      expect(result.failure).toBe('retry-later')
    }
    expect((await loadLiveCells('wf', 'save'))?.cells.map((c) => c.value)).toEqual(['t0', 't1', 't2'])
    google.validTokens.add('good')
    await send()
    expect(rows().slice(1).map((r) => r[1])).toEqual(['t0', 't1', 't2'])
  })
})

describe('a value handed over twice (6.1)', () => {
  test('after a restart the same value is queued once and written once', async () => {
    google.addSheet('s1', [['url', 'title', 'price']])
    const cell = { itemKey: 'a1', column: 'title', value: 'Bike' }
    await enqueueLiveCells('wf', 'save', meta(), [cell])
    await enqueueLiveCells('wf', 'save', meta(), [cell])
    expect((await loadLiveCells('wf', 'save'))?.cells).toHaveLength(1)
    await send()
    expect(rows()).toEqual([['url', 'title', 'price'], ['', 'Bike']])
  })
})
