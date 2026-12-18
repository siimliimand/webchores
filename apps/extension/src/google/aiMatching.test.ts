import { describe, expect, test } from 'vitest'
import { MAX_HEADER_NAMES, MAX_NAME_CHARS, matchingRequest, parseMatching } from './aiMatching'

describe('the request for a suggested matching', () => {
  test('carries only the header names, the step\'s column names and the instruction', () => {
    const turns = matchingRequest({ headers: ['Nimi', 'Hind'], columns: ['title', 'price'], instruction: 'save title and price' })
    expect(turns).toHaveLength(1)
    const body = turns[0]!.content
    expect(body).toContain('"headers":["Nimi","Hind"]')
    expect(body).toContain('"columns":["title","price"]')
    expect(body).toContain('save title and price')
  })

  test('is cut to 50 names of 80 characters and never holds a file, a row or a key', () => {
    const headers = Array.from({ length: 80 }, (_, i) => `H${i}${'x'.repeat(100)}`)
    const body = matchingRequest({ headers, columns: ['a'], instruction: 'x'.repeat(1000) })[0]!.content
    const sent = JSON.parse(body.split('\n').at(-1)!) as { headers: string[]; instruction: string; [key: string]: unknown }
    expect(sent.headers).toHaveLength(MAX_HEADER_NAMES)
    expect(sent.headers.every((name) => name.length <= MAX_NAME_CHARS)).toBe(true)
    expect(Object.keys(sent).sort()).toEqual(['columns', 'headers', 'instruction'])
    expect(sent.instruction.length).toBeLessThanOrEqual(300)
  })
})

describe('the answer', () => {
  const input = { headers: ['Nimi', 'Hind', 'Märkus'], columns: ['title', 'price'] }
  test('keeps what exists, once', () => {
    expect(parseMatching('Here: {"matching": {"title": "Nimi", "price": "Hind", "other": "Märkus"}}', input)).toEqual({ title: 'Nimi', price: 'Hind' })
    expect(parseMatching('{"matching": {"title": "Nimi", "price": "Nimi"}}', input)).toEqual({ title: 'Nimi' })
    expect(parseMatching('{"matching": {"title": "Not there"}}', input)).toEqual({})
    expect(parseMatching('no json', input)).toEqual({})
  })
})
