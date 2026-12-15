/**
 * add-workflow-memory task 3.2: the CSV writer, checked by reading its output
 * back with an independent minimal CSV reader (both `file-capture`
 * requirements).
 */
import { describe, expect, test } from 'vitest'
import { isFormulaLike, protectCell, writeCsv } from './csv'

/** A small RFC 4180 reader: BOM stripped, quotes, doubled quotes, line breaks inside quotes. */
function readCsv(bytes: Uint8Array, separator = ','): string[][] {
  let text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes)
  if (text.startsWith('﻿')) text = text.slice(1)
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < text.length; index++) {
    const char = text[index] ?? ''
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        cell += '"'
        index += 1
      } else if (char === '"') quoted = false
      else cell += char
    } else if (char === '"') quoted = true
    else if (char === separator) {
      row.push(cell)
      cell = ''
    } else if (char === '\r' && text[index + 1] === '\n') {
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
      index += 1
    } else cell += char
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell)
    rows.push(row)
  }
  return rows
}

describe('writeCsv: special characters survive', () => {
  test('commas, quotes, line breaks and letters such as õ come back as the same text', () => {
    const tricky = 'Tõll, "suur"\nja veel tekst'
    const bytes = writeCsv(['Name', 'Note'], [[tricky, 'plain'], ['Ärni', 'a;b']])
    expect(readCsv(bytes)).toEqual([['Name', 'Note'], [tricky, 'plain'], ['Ärni', 'a;b']])
  })

  test('starts with the UTF-8 byte-order mark, and the text decodes as UTF-8', () => {
    const bytes = writeCsv(['Nimi'], [['Jüri']])
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf])
    expect(new TextDecoder().decode(bytes)).toContain('Jüri')
  })

  test('one header line, one line per row, CRLF endings', () => {
    const text = new TextDecoder().decode(writeCsv(['A', 'B'], [['1', '2'], ['3', '4']]))
    expect(text.replace('﻿', '')).toBe('A,B\r\n1,2\r\n3,4\r\n')
  })

  test('a semicolon separator is used and read back', () => {
    const bytes = writeCsv(['A', 'B'], [['1,5', 'x;y']], 'semicolon')
    expect(readCsv(bytes, ';')).toEqual([['A', 'B'], ['1,5', 'x;y']])
    expect(new TextDecoder().decode(bytes)).toContain('1,5;"x;y"')
  })

  test('leading and trailing spaces are kept inside quotes', () => {
    expect(readCsv(writeCsv(['A'], [['  padded  ']]))).toEqual([['A'], ['  padded  ']])
  })

  test('a short row is padded with empty cells and no rows gives only the header', () => {
    expect(readCsv(writeCsv(['A', 'B'], [['1']]))).toEqual([['A', 'B'], ['1', '']])
    expect(readCsv(writeCsv(['A', 'B'], []))).toEqual([['A', 'B']])
  })
})

describe('writeCsv: page text cannot become a formula', () => {
  test('a formula in a product name is written as text', () => {
    const name = '=HYPERLINK("http://example.com")'
    expect(protectCell(name)).toBe(`'${name}`)
    const cells = readCsv(writeCsv(['Name'], [[name]]))[1]
    expect(cells?.[0]).toBe(`'${name}`)
    expect(cells?.[0]?.startsWith("'=")).toBe(true)
  })

  test.each(['=1+1', '+SUM(A1)', '-cmd|x', '@SUM(A1)', '\tx', '\rx'])('%j is protected', (cell) => {
    expect(isFormulaLike(cell)).toBe(true)
    expect(protectCell(cell)).toBe(`'${cell}`)
  })

  test.each(['-12.50', '+3', '-7', '1,5', '1e5', '.5'])('the number %j is written unchanged', (cell) => {
    expect(isFormulaLike(cell)).toBe(false)
    expect(readCsv(writeCsv(['N'], [[cell]]))[1]?.[0]).toBe(cell === '1,5' ? '1,5' : cell)
  })

  test('ordinary text and the header line are treated the same way', () => {
    expect(protectCell('Kettle')).toBe('Kettle')
    expect(readCsv(writeCsv(['=Name'], [['x']]))[0]).toEqual(["'=Name"])
  })
})
