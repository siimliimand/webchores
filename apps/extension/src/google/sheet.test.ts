import { beforeEach, describe, expect, test } from 'vitest'
import { FakeGoogle, fakeAuth } from './fakeGoogle'
import { addRowsToSheet, MAX_BATCH_ROWS, MAX_CELL_CHARS, type SheetBatch, type SheetTarget } from './sheet'
import { GoogleWriteError } from './errors'

let google: FakeGoogle
const target: SheetTarget = { fileId: 'sheet1', sheetId: 0, sheetTitle: 'Sheet1' }
const deps = () => ({ fetch: google.fetch as typeof fetch, auth: fakeAuth(google) })
const batch = (extra: Partial<SheetBatch> = {}): SheetBatch => ({
  batchId: 'b1', metadataKey: 'webchores:wf:row', columns: ['Title', 'Price'], numbers: ['Price'],
  rows: [{ Title: 'Bike', Price: '1 299,00' }, { Title: 'Car', Price: '5000' }], ...extra,
})
beforeEach(() => {
  google = new FakeGoogle()
})

describe('adding rows to a Sheet (task 7.2)', () => {
  test('an empty sheet gets the header and the rows', async () => {
    google.addSheet('sheet1')
    const result = await addRowsToSheet(deps(), target, batch())
    expect(result).toMatchObject({ added: 2, alreadyThere: false })
    expect(google.sheet('sheet1').tabs[0]!.rows).toEqual([['Title', 'Price'], ['Bike', 1299], ['Car', 5000]])
  })

  test('rows go into the sheet\'s own column order, other columns stay empty', async () => {
    google.addSheet('sheet1', [['Note', 'Price', 'Title']])
    await addRowsToSheet(deps(), target, batch())
    expect(google.sheet('sheet1').tabs[0]!.rows.slice(1)).toEqual([['', 1299, 'Bike'], ['', 5000, 'Car']])
  })

  test('a missing column is named and nothing is added', async () => {
    google.addSheet('sheet1', [['Title']])
    const error = await addRowsToSheet(deps(), target, batch()).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(GoogleWriteError)
    expect((error as GoogleWriteError).failure).toBe('column-missing')
    expect((error as GoogleWriteError).column).toBe('Price')
    expect(google.sheet('sheet1').tabs[0]!.rows).toEqual([['Title']])
  })

  test('text that looks like a formula is saved as text', async () => {
    google.addSheet('sheet1')
    await addRowsToSheet(deps(), target, batch({ rows: [{ Title: '=HYPERLINK("http://evil.example","x")', Price: 'abc' }] }))
    expect(google.sheet('sheet1').tabs[0]!.rows[1]).toEqual(['=HYPERLINK("http://evil.example","x")', 'abc'])
    const sent = google.calls.find((call) => call.url.endsWith(':batchUpdate'))
    expect(sent).toBeDefined()
  })

  test('a very long text is cut and counted', async () => {
    google.addSheet('sheet1')
    const result = await addRowsToSheet(deps(), target, batch({ rows: [{ Title: 'x'.repeat(MAX_CELL_CHARS + 10), Price: '1' }] }))
    expect(result.truncated).toBe(1)
    expect(String(google.sheet('sheet1').tabs[0]!.rows[1]![0]).length).toBe(MAX_CELL_CHARS)
  })

  test('1,200 rows go in batches of 500, in order, once each', async () => {
    google.addSheet('sheet1')
    const all = Array.from({ length: 1200 }, (_, i) => ({ Title: `t${i}`, Price: String(i) }))
    for (let from = 0, n = 0; from < all.length; from += MAX_BATCH_ROWS, n++) {
      await addRowsToSheet(deps(), target, batch({ batchId: `b${n}`, rows: all.slice(from, from + MAX_BATCH_ROWS) }))
    }
    const rows = google.sheet('sheet1').tabs[0]!.rows
    expect(rows).toHaveLength(1201)
    expect(rows[1]).toEqual(['t0', 0])
    expect(rows[1200]).toEqual(['t1199', 1199])
    expect(google.sheet('sheet1').metadata.get('webchores:wf:row')).toBe('b2')
  })

  test('a batch of more than 500 rows is refused', async () => {
    google.addSheet('sheet1')
    const rows = Array.from({ length: 501 }, () => ({ Title: 'a', Price: '1' }))
    await expect(addRowsToSheet(deps(), target, batch({ rows }))).rejects.toThrow(/at most 500/)
  })

  test('a lost answer: the retry finds the marker and adds nothing twice', async () => {
    google.addSheet('sheet1')
    google.loseNextAnswer()
    const first = await addRowsToSheet(deps(), target, batch()).catch((e: unknown) => e)
    expect((first as GoogleWriteError).failure).toBe('retry-later')
    expect(google.sheet('sheet1').tabs[0]!.rows).toHaveLength(3) // it WAS applied
    const again = await addRowsToSheet(deps(), target, batch())
    expect(again).toMatchObject({ added: 0, alreadyThere: true })
    expect(google.sheet('sheet1').tabs[0]!.rows).toHaveLength(3)
  })

  test('a failed call adds nothing, and the same batch can be sent again', async () => {
    google.addSheet('sheet1')
    google.failNext(503, (url) => url.endsWith(':batchUpdate'))
    const error = await addRowsToSheet(deps(), target, batch()).catch((e: unknown) => e)
    expect((error as GoogleWriteError).failure).toBe('retry-later')
    expect(google.sheet('sheet1').tabs[0]!.rows).toEqual([])
    await addRowsToSheet(deps(), target, batch())
    expect(google.sheet('sheet1').tabs[0]!.rows).toHaveLength(3)
  })

  test('answers map to what the user can do', async () => {
    google.addSheet('sheet1')
    for (const [status, failure] of [[429, 'retry-later'], [500, 'retry-later'], [403, 'choose-another-file'], [404, 'choose-another-file']] as const) {
      google.failNext(status, (url) => url.includes('/values/'))
      const error = await addRowsToSheet(deps(), target, batch()).catch((e: unknown) => e)
      expect((error as GoogleWriteError).failure, String(status)).toBe(failure)
    }
  })

  test('a refused token is dropped and tried once more, then asks to connect again', async () => {
    google.addSheet('sheet1')
    google.validTokens = new Set(['fresh'])
    const auth = fakeAuth(google, 'stale')
    await addRowsToSheet({ fetch: google.fetch as typeof fetch, auth }, target, batch())
    expect(auth.dropped).toEqual(['stale'])
    expect(google.sheet('sheet1').tabs[0]!.rows).toHaveLength(3)

    google.validTokens = new Set()
    const hopeless = fakeAuth(google, 'stale')
    const error = await addRowsToSheet({ fetch: google.fetch as typeof fetch, auth: { token: hopeless.token, drop: async () => {} } }, target, batch({ batchId: 'b9' })).catch((e: unknown) => e)
    expect((error as GoogleWriteError).failure).toBe('sign-in-again')
  })

  test('a removed sheet is named', async () => {
    google.addSheet('sheet1')
    const error = await addRowsToSheet(deps(), { ...target, sheetTitle: 'Gone' }, batch()).catch((e: unknown) => e)
    expect((error as GoogleWriteError).failure).toBe('sheet-gone')
  })
})

describe('matched columns (simplify-saving-data, 3.2)', () => {
  test('values go under the names they were matched to', async () => {
    google.addSheet('sheet1', [['Nimi', 'Märkus', 'Hind']])
    await addRowsToSheet(deps(), target, batch({ matching: { Title: 'Nimi', Price: 'Hind' } }))
    expect(google.sheet('sheet1').tabs[0]!.rows.slice(1)).toEqual([['Bike', '', 1299], ['Car', '', 5000]])
  })

  test('an older choice without a map still goes by the step\'s own names', async () => {
    google.addSheet('sheet1', [['Price', 'Title']])
    await addRowsToSheet(deps(), target, batch())
    expect(google.sheet('sheet1').tabs[0]!.rows.slice(1)).toEqual([[1299, 'Bike'], [5000, 'Car']])
  })

  test('names that are not in the map are used as they are', async () => {
    google.addSheet('sheet1', [['Title', 'Hind']])
    await addRowsToSheet(deps(), target, batch({ matching: { Price: 'Hind' } }))
    expect(google.sheet('sheet1').tabs[0]!.rows.slice(1)).toEqual([['Bike', 1299], ['Car', 5000]])
  })

  test('a matched column that is gone is named as the Sheet knows it, and nothing is added', async () => {
    google.addSheet('sheet1', [['Nimi']])
    const error = await addRowsToSheet(deps(), target, batch({ matching: { Title: 'Nimi', Price: 'Hind' } })).catch((e: unknown) => e)
    expect((error as GoogleWriteError).column).toBe('Hind')
    expect(google.sheet('sheet1').tabs[0]!.rows).toEqual([['Nimi']])
  })

  test('an empty sheet gets the step\'s names, not the matching', async () => {
    google.addSheet('sheet1')
    await addRowsToSheet(deps(), target, batch({ matching: { Title: 'Nimi' } }))
    expect(google.sheet('sheet1').tabs[0]!.rows[0]).toEqual(['Title', 'Price'])
  })
})
