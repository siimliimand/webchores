import { describe, expect, test } from 'vitest'
import { decimalIsUnclear, readNumber } from './numberReader'

const value = (text: string, decimal: '.' | ',' = '.'): number | string => {
  const r = readNumber(text, decimal)
  return r.ok ? r.value : r.reason
}

describe('readNumber', () => {
  test.each([
    ['1 299,00 €', ',', 1299],
    ['1 299,00 €', ',', 1299],
    ['1 299,00', ',', 1299],
    ['1,299.00', '.', 1299],
    ['1,299', '.', 1299],
    ['1,299', ',', 1.299],
    ['1.299,5 EUR', ',', 1299.5],
    ["1'299.50", '.', 1299.5],
    ['Hind: 45 €', ',', 45],
    ['€45.90', '.', 45.9],
    ['-12,5', ',', -12.5],
    ['−7', '.', -7],
    ['1 234 567', '.', 1234567],
  ] as const)('%s with decimal %s is %s', (text, decimal, expected) => {
    expect(value(text, decimal)).toBe(expected)
  })

  test('a text without a number', () => {
    expect(value('Ask for price')).toBe('none')
    expect(value('')).toBe('none')
  })

  test('ranges and several numbers are not readable', () => {
    expect(value('10–20 €')).toBe('several')
    expect(value('10-20 €')).toBe('several')
    expect(value('5 3 pieces')).toBe('several')
  })

  test('dates and odd groupings are unclear', () => {
    expect(value('12.03.2024', ',')).toBe('unclear')
    expect(value('12.03.2024', '.')).toBe('unclear')
    expect(value('1,29,900', '.')).toBe('unclear')
  })

  test('a hyphen inside a word is not a minus', () => {
    expect(value('item-5')).toBe(5)
  })
})

describe('decimalIsUnclear', () => {
  test('one separator followed by exactly three digits', () => {
    expect(decimalIsUnclear('1,299')).toBe(true)
    expect(decimalIsUnclear('1.299 €')).toBe(true)
  })
  test('clear cases', () => {
    expect(decimalIsUnclear('1 299,00 €')).toBe(false)
    expect(decimalIsUnclear('1,299.00')).toBe(false)
    expect(decimalIsUnclear('45,5')).toBe(false)
    expect(decimalIsUnclear('299')).toBe(false)
    expect(decimalIsUnclear('10–20')).toBe(false)
  })
})
