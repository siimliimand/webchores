/**
 * Placeholder masking tests (task 2.7): month/email/number/text
 * classification, stable placeholder minting (continues past an existing
 * recording's names), and the mapping entry shape. Storage is NOT touched
 * here by design — the session owns the device-only mapping store; the
 * password path is asserted in captureContent.test.ts (sensitive actions
 * carry no value at all, so a password cannot reach this module).
 */

import { describe, expect, test } from 'vitest'
import { classifyValue, createPlaceholderNamer, maskValue } from './mask'

describe('classifyValue', () => {
  test('ISO YYYY-MM is a month', () => {
    expect(classifyValue('2026-03')).toBe('month')
    expect(classifyValue('2026-12')).toBe('month')
  })

  test('month-name forms are months (the fixture labels: "March 2026")', () => {
    expect(classifyValue('March 2026')).toBe('month')
    expect(classifyValue('march')).toBe('month')
    expect(classifyValue('Mar 2026')).toBe('month')
    expect(classifyValue('2026 March')).toBe('month')
  })

  test('near-miss month shapes stay honest', () => {
    expect(classifyValue('2026-13')).toBe('text')
    expect(classifyValue('2026-3')).toBe('text')
    expect(classifyValue('26-03')).toBe('text')
    expect(classifyValue('Marchtober 2026')).toBe('text')
  })

  test('emails', () => {
    expect(classifyValue('ada@example.com')).toBe('email')
    expect(classifyValue('ada+tag@sub.example.co.uk')).toBe('email')
    expect(classifyValue('not-an-email')).toBe('text')
    expect(classifyValue('a@b')).toBe('text')
  })

  test('numbers: integers, decimals, thousands separators, signs', () => {
    expect(classifyValue('1234567890')).toBe('number')
    expect(classifyValue('12.5')).toBe('number')
    expect(classifyValue('-3')).toBe('number')
    expect(classifyValue('+1,234.56')).toBe('number')
    expect(classifyValue('12,34')).toBe('text')
    expect(classifyValue('1.2.3')).toBe('text')
  })

  test('everything else is text', () => {
    expect(classifyValue('hello world')).toBe('text')
    // Documented v1 gap: YYYY-MM-DD is NOT classified as date yet (design open question).
    expect(classifyValue('2026-03-15')).toBe('text')
    expect(classifyValue('   ')).toBe('text')
  })
})

describe('createPlaceholderNamer', () => {
  test('mints v1, v2, … from scratch', () => {
    const namer = createPlaceholderNamer()
    expect(namer.next()).toBe('v1')
    expect(namer.next()).toBe('v2')
    expect(namer.next()).toBe('v3')
  })

  test('continues past the names a recording already uses', () => {
    const namer = createPlaceholderNamer(['v1', 'v2'])
    expect(namer.next()).toBe('v3')
  })

  test('never collides, even with a sparse existing set', () => {
    const namer = createPlaceholderNamer(['v1', 'v3'])
    expect(namer.next()).toBe('v4')
    expect(namer.next()).toBe('v5')
  })

  test('ignores names that are not v<n>', () => {
    const namer = createPlaceholderNamer(['month', 'v7'])
    expect(namer.next()).toBe('v8')
  })
})

describe('maskValue', () => {
  test('classifies, names and returns the mapping entry for the device-only store', () => {
    const masked = maskValue('2026-03', createPlaceholderNamer(['v1']))
    if ('dropped' in masked) throw new Error('expected a masked value')
    expect(masked.placeholderName).toBe('v2')
    expect(masked.type).toBe('month')
    expect(masked.mapping).toEqual({ value: '2026-03', type: 'month' })
  })

  test('drops empty values (nothing typed, nothing to replay)', () => {
    expect(maskValue('', createPlaceholderNamer())).toEqual({ dropped: true })
    expect(maskValue('   ', createPlaceholderNamer())).toEqual({ dropped: true })
  })

  test('the step value the session writes is the placeholder reference', () => {
    const namer = createPlaceholderNamer()
    const masked = maskValue('ada@example.com', namer)
    if ('dropped' in masked) throw new Error('expected a masked value')
    // The recording declares the typed input and the step carries {{name}};
    // this module only supplies the classification/naming — no storage.
    expect(`{{${masked.placeholderName}}}`).toBe('{{v1}}')
  })
})
