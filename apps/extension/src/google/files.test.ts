import { beforeEach, describe, expect, test } from 'vitest'
import { FakeGoogle, fakeAuth } from './fakeGoogle'
import { checkDoc, createDoc, createSheet, describeSheet, readHeader } from './files'
import { GoogleWriteError } from './errors'

let google: FakeGoogle
const deps = () => ({ fetch: google.fetch as typeof fetch, auth: fakeAuth(google) })
beforeEach(() => {
  google = new FakeGoogle()
})

describe('files (task 6.4)', () => {
  test('creates a new Sheet and a new Doc', async () => {
    const sheet = await createSheet(deps(), 'My ads')
    const doc = await createDoc(deps(), 'My notes')
    expect(google.sheet(sheet.fileId).title).toBe('My ads')
    expect(google.doc(doc.fileId).title).toBe('My notes')
  })
  test('lists the sheets of a Sheet and reads its first row', async () => {
    google.addSheet('s1', [['Title', 'Price'], ['a', 1]], 'Ads')
    const info = await describeSheet(deps(), 's1')
    expect(info).toEqual({ fileId: 's1', name: 'Ads', tabs: [{ sheetId: 0, title: 'Sheet1' }] })
    expect(await readHeader(deps(), 's1', 'Sheet1')).toEqual(['Title', 'Price'])
  })
  test('a file the extension cannot open, or of the wrong kind, is refused here', async () => {
    google.addDoc('d1')
    await expect(describeSheet(deps(), 'nothing')).rejects.toBeInstanceOf(GoogleWriteError)
    await expect(describeSheet(deps(), 'd1')).rejects.toBeInstanceOf(GoogleWriteError)
    await expect(checkDoc(deps(), 'nothing')).rejects.toBeInstanceOf(GoogleWriteError)
    await expect(checkDoc(deps(), 'd1')).resolves.toBeUndefined()
  })
})
