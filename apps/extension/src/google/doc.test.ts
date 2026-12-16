import { beforeEach, describe, expect, test } from 'vitest'
import { FakeGoogle, fakeAuth } from './fakeGoogle'
import { addLinesToDoc, type DocBatch } from './doc'
import { GoogleWriteError } from './errors'

let google: FakeGoogle
const deps = () => ({ fetch: google.fetch as typeof fetch, auth: fakeAuth(google) })
const target = { fileId: 'doc1' }
const batch = (extra: Partial<DocBatch> = {}): DocBatch => ({ batchId: 'b1', rangePrefix: 'webchores:wf:row', lines: ['Bike – 1299', 'Car – 5000'], ...extra })
beforeEach(() => {
  google = new FakeGoogle()
})

describe('adding lines to a Doc (task 7.3)', () => {
  test('an empty document gets the lines', async () => {
    google.addDoc('doc1')
    await addLinesToDoc(deps(), target, batch())
    expect(google.doc('doc1').text).toBe('Bike – 1299\nCar – 5000')
    expect([...google.doc('doc1').ranges.keys()]).toEqual(['webchores:wf:row:b1'])
  })

  test('lines go at the end and the text before them is untouched', async () => {
    google.addDoc('doc1', 'My notes')
    await addLinesToDoc(deps(), target, batch())
    expect(google.doc('doc1').text).toBe('My notes\nBike – 1299\nCar – 5000')
  })

  test('a second batch adds more and replaces the earlier marker, not the text', async () => {
    google.addDoc('doc1')
    await addLinesToDoc(deps(), target, batch())
    await addLinesToDoc(deps(), target, batch({ batchId: 'b2', lines: ['Boat – 9'] }))
    expect(google.doc('doc1').text).toBe('Bike – 1299\nCar – 5000\nBoat – 9')
    expect([...google.doc('doc1').ranges.keys()]).toEqual(['webchores:wf:row:b2'])
  })

  test('a lost answer: the retry sees the marker and adds nothing twice', async () => {
    google.addDoc('doc1')
    google.loseNextAnswer()
    const error = await addLinesToDoc(deps(), target, batch()).catch((e: unknown) => e)
    expect((error as GoogleWriteError).failure).toBe('retry-later')
    expect(google.doc('doc1').text).toBe('Bike – 1299\nCar – 5000')
    expect(await addLinesToDoc(deps(), target, batch())).toMatchObject({ alreadyThere: true, added: 0 })
    expect(google.doc('doc1').text).toBe('Bike – 1299\nCar – 5000')
  })

  test('text changed in between: the document is read again and the lines still go to the end', async () => {
    const file = google.addDoc('doc1', 'first')
    google.onDocRead = (doc) => {
      doc.text += '\nsomeone typed this'
      doc.revision += 1
    }
    await addLinesToDoc(deps(), target, batch())
    expect(file.text).toBe('first\nsomeone typed this\nBike – 1299\nCar – 5000')
  })

  test('a document that keeps changing is tried again later', async () => {
    const file = google.addDoc('doc1')
    const bump = (doc: typeof file): void => {
      doc.revision += 1
      google.onDocRead = bump
    }
    google.onDocRead = bump
    const error = await addLinesToDoc(deps(), target, batch()).catch((e: unknown) => e)
    expect((error as GoogleWriteError).failure).toBe('retry-later')
    expect(file.text).toBe('')
  })

  test('a missing or forbidden document asks for another file', async () => {
    const missing = await addLinesToDoc(deps(), { fileId: 'nope' }, batch()).catch((e: unknown) => e)
    expect((missing as GoogleWriteError).failure).toBe('choose-another-file')
  })
})
