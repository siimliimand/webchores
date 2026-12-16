import { describe, expect, test } from 'vitest'
import { branchComparisons, conditionSentence, evaluateCondition, toCondition, type Condition } from './condition'

const price: Condition = {
  join: 'all',
  otherwise: 'path',
  comparisons: [
    { read: 'a', is: 'less', value: '1500', as: 'number', decimal: ',' },
    { read: 'b', is: 'equals', value: 'Tartu' },
  ],
}

describe('condition (task 3.1)', () => {
  test('the old form is read as one comparison that skips the item', () => {
    expect(toCondition('s3', { is: 'contains', text: 'osaline' })).toEqual({
      join: 'all', otherwise: 'skip', comparisons: [{ read: 's3', is: 'contains', value: 'osaline' }],
    })
    expect(toCondition('s3', price)).toBe(price)
  })
  test('the spec scenario: 1299 and Tallinn with "all of these"', () => {
    const verdict = evaluateCondition(price, { a: '1 299,00 €', b: 'Tallinn' })
    expect(verdict.comparisons.map((entry) => entry.met)).toEqual([true, false])
    expect(verdict.met).toBe(false)
    expect(evaluateCondition({ ...price, join: 'any' }, { a: '1 299,00 €', b: 'Tallinn' }).met).toBe(true)
  })
  test('text comparisons ignore case; empty and not empty need no value', () => {
    const c: Condition = { join: 'all', otherwise: 'skip', comparisons: [{ read: 'a', is: 'contains', value: 'OSALINE' }, { read: 'b', is: 'empty', value: '' }] }
    expect(evaluateCondition(c, { a: 'täis või osaline', b: '' }).met).toBe(true)
    expect(evaluateCondition(c, { a: 'täis või osaline', b: 'x' }).met).toBe(false)
  })
  test('a price that cannot be read is never "less than"', () => {
    const verdict = evaluateCondition({ join: 'all', otherwise: 'skip', comparisons: [{ read: 'a', is: 'less', value: '100', as: 'number' }] }, { a: '10–20 €' })
    expect(verdict.met).toBe(false)
    expect(verdict.comparisons[0]?.reason).toBe('several')
  })
  test('the branch fields: first comparison plain, the rest in all/any', () => {
    expect(branchComparisons(price, (id) => `v_${id}`)).toEqual({
      left: '{{v_a}}', op: '<', right: '1500', as: 'number', decimal: ',',
      all: [{ left: '{{v_b}}', op: '==', right: 'Tartu', ignoreCase: true }],
    })
    expect(branchComparisons({ ...price, join: 'any' }, (id) => id).any).toHaveLength(1)
  })
  test('the sentence never carries the value read', () => {
    expect(conditionSentence(price, (id) => (id === 'a' ? 'Price' : 'Town'))).toBe('Price is less than “1500” and Town equals “Tartu”')
  })
})
