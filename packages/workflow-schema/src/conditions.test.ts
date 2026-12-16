import { describe, expect, test } from 'vitest'
import { evaluateComparison } from './conditions'
import type { BranchOp } from './schema'

describe('evaluateComparison, text', () => {
  const table: [BranchOp, string, string, boolean][] = [
    ['==', 'a', 'a', true],
    ['==', 'a', 'b', false],
    ['!=', 'a', 'b', true],
    ['!=', 'a', 'a', false],
    ['contains', 'osaline töö', 'osaline', true],
    ['contains', 'täis', 'osaline', false],
    ['not_contains', 'täis', 'osaline', true],
    ['not_contains', 'osaline', 'osaline', false],
    ['>', '10', '9', true],
    ['>', '9', '10', false],
    ['<', '9', '10', true],
    ['>=', '9', '9', true],
    ['<=', '10', '9', false],
    ['>', 'b', 'a', true],
  ]
  test.each(table)('%s on "%s" and "%s" is %s', (op, left, right, met) => {
    expect(evaluateComparison(left, right, { op }).met).toBe(met)
  })
  test('ignoreCase', () => {
    expect(evaluateComparison('OSALINE', 'osaline', { op: 'contains', ignoreCase: true }).met).toBe(true)
    expect(evaluateComparison('OSALINE', 'osaline', { op: 'not_contains', ignoreCase: true }).met).toBe(false)
    expect(evaluateComparison('OSALINE', 'osaline', { op: '==' }).met).toBe(false)
  })
  test('is empty and is not empty are == and != on ""', () => {
    expect(evaluateComparison('', '', { op: '==' }).met).toBe(true)
    expect(evaluateComparison('x', '', { op: '!=' }).met).toBe(true)
  })
})

describe('evaluateComparison, as a number', () => {
  const numeric: [BranchOp, string, string, boolean][] = [
    ['==', '1 299,00 €', '1299', true],
    ['!=', '1 299,00 €', '1299', false],
    ['>', '1 299,00 €', '1000', true],
    ['<', '1 299,00 €', '1500', true],
    ['<', '1 299,00 €', '1299', false],
    ['>=', '1 299,00 €', '1299', true],
    ['<=', '1 299,00 €', '1298', false],
  ]
  test.each(numeric)('%s on "%s" and %s is %s', (op, left, right, met) => {
    expect(evaluateComparison(left, right, { op, as: 'number', decimal: ',' }).met).toBe(met)
  })
  test('a missing price is never less than 100, nor different from 100', () => {
    for (const op of ['<', '>', '<=', '>=', '==', '!='] as const) {
      const result = evaluateComparison('Ask for price', '100', { op, as: 'number' })
      expect(result.met).toBe(false)
      expect(result.unreadable).toBe('left')
      expect(result.reason).toBe('none')
    }
  })
  test('a range is not met and says so', () => {
    const result = evaluateComparison('10–20 €', '15', { op: '<', as: 'number' })
    expect(result).toEqual({ met: false, unreadable: 'left', reason: 'several' })
  })
  test('the decimal sign changes the reading', () => {
    expect(evaluateComparison('1,299', '1300', { op: '<', as: 'number', decimal: '.' }).met).toBe(true)
    expect(evaluateComparison('1,299', '2', { op: '<', as: 'number', decimal: ',' }).met).toBe(true)
  })
})
