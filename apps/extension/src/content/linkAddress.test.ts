// @vitest-environment jsdom
/** The address of an item's link (a click step with `open: "address"`). */
import { describe, expect, test } from 'vitest'
import { startInpage, type InpageRuntime } from './inpage'
import { linkAddressOfElement, readLinkAddressInDocument } from './inpageCore'

function page(body: string): Document {
  const doc = document.implementation.createHTMLDocument('t')
  const base = doc.createElement('base')
  base.setAttribute('href', 'https://jobs.example/list')
  doc.head.appendChild(base)
  doc.body.innerHTML = body
  return doc
}

const of = (body: string): string | null => linkAddressOfElement(page(body).querySelector('#item') as Element)

describe('linkAddressOfElement', () => {
  test('the link around the element, or the element itself', () => {
    expect(of('<a href="/job/1"><span id="item">Job</span></a>')).toBe('https://jobs.example/job/1')
    expect(of('<a id="item" href="job/2">Job</a>')).toBe('https://jobs.example/job/2')
  })

  test('else the only link inside it', () => {
    expect(of('<ul><li id="item"><b>Job</b> <a href="/job/3">open</a></li></ul>')).toBe('https://jobs.example/job/3')
    expect(of('<ul><li id="item"><a href="/company">Acme</a> <a href="/job/3">open</a></li></ul>')).toBeNull()
  })

  test('nothing for an element without a web address', () => {
    expect(of('<li id="item">Job</li>')).toBeNull()
    expect(of('<a id="item" href="#">Job</a>')).toBeNull()
    expect(of('<a id="item" href="">Job</a>')).toBeNull()
    expect(of('<a id="item" href="javascript:void(0)">Job</a>')).toBeNull()
    expect(of('<a id="item" href="mailto:a@b.example">Job</a>')).toBeNull()
  })

  test('a "#/…" route is an address', () => {
    expect(of('<a id="item" href="#/job/4">Job</a>')).toBe('https://jobs.example/list#/job/4')
  })
})

describe('the link-address command', () => {
  test('finds the n-th item and answers its address without clicking', () => {
    const doc = page('<ul><li><a href="/job/1">one</a></li><li><a href="/job/2">two</a></li></ul>')
    let clicks = 0
    doc.addEventListener('click', () => (clicks += 1))
    expect(readLinkAddressInDocument(doc, 'nth=2|css=li', undefined)).toBe('https://jobs.example/job/2')

    let listener: ((message: unknown, sender: unknown, sendResponse: (reply?: unknown) => void) => boolean | void) | undefined
    const runtime: InpageRuntime = { onMessage: { addListener: (added) => (listener = added) }, sendMessage: async () => undefined }
    startInpage(runtime, doc)
    let reply: unknown
    listener?.({ type: 'link-address', runId: 'r', stepId: 's', locator: 'nth=1|css=li' }, {}, (answer) => (reply = answer))
    expect(reply).toMatchObject({ type: 'link-address-result', address: 'https://jobs.example/job/1' })
    expect(clicks).toBe(0)
  })
})
