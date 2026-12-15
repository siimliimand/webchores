import { readFileSync } from 'node:fs'
import { describe, expect, test } from 'vitest'
import {
  PlaceholderResolutionError,
  extractPlaceholderNames,
  interpolate,
  previousMonth,
  resolveInputs,
} from './interpolate'
import type { WorkflowDocument as ParsedDocument } from './schema'

describe('extractPlaceholderNames', () => {
  test('finds names in order and tolerates whitespace', () => {
    expect(extractPlaceholderNames('{{a}} and {{ b }} again {{a}}')).toEqual(['a', 'b'])
  })

  test('ignores malformed tokens', () => {
    expect(extractPlaceholderNames('{{1x}} {{}} {x}')).toEqual([])
  })
})

describe('interpolate', () => {
  test('replaces every occurrence', () => {
    expect(interpolate('statement:{{month}} ({{month}})', { month: '2025-12' })).toBe(
      'statement:2025-12 (2025-12)',
    )
  })

  test('throws a typed error naming the unknown placeholder', () => {
    const run = () => interpolate('{{a}}-{{missing}}', { a: '1' })
    expect(run).toThrow(PlaceholderResolutionError)
    try {
      run()
    } catch (error) {
      expect((error as PlaceholderResolutionError).code).toBe('PLACEHOLDER_UNKNOWN')
      expect((error as PlaceholderResolutionError).placeholder).toBe('missing')
      expect((error as PlaceholderResolutionError).message).toContain('a')
    }
  })
})

describe('previousMonth', () => {
  test('resolves against a fixed reference time', () => {
    expect(previousMonth(new Date('2026-01-25T00:00:00Z'))).toBe('2025-12')
    expect(previousMonth(new Date('2025-12-31T23:59:59Z'))).toBe('2025-11')
    expect(previousMonth(new Date('2026-03-01T00:00:00Z'))).toBe('2026-02')
    expect(previousMonth(new Date('2026-07-15T12:00:00Z'))).toBe('2026-06')
  })
})

describe('resolveInputs', () => {
  const doc = {
    id: 'wf_x',
    inputs: {
      month: { type: 'month', default: 'previous_month' },
      tag: { type: 'text', default: '2026', required: true },
      limit: { type: 'number', default: 10 },
      secret: { type: 'text', required: true },
      optional: { type: 'text' },
    },
  } as unknown as ParsedDocument

  test('resolves defaults, coercing numbers, and drops unset optional inputs', () => {
    const result = resolveInputs(doc, { secret: 'keep-out-of-the-doc' }, new Date('2026-01-25T00:00:00Z'))
    expect(result).toEqual({
      ok: true,
      values: { month: '2025-12', tag: '2026', limit: '10', secret: 'keep-out-of-the-doc' },
    })
  })

  test('overrides win over defaults and resolve previous_month too', () => {
    const result = resolveInputs(
      doc,
      { month: 'previous_month', tag: 'other', secret: 's' },
      new Date('2026-02-10T00:00:00Z'),
    )
    expect(result).toEqual({ ok: true, values: { month: '2026-01', tag: 'other', limit: '10', secret: 's' } })
  })

  test('a required input without default or override is an error', () => {
    const noSecret = { ...doc, inputs: { ...doc.inputs, secret: { type: 'text', required: true } } } as ParsedDocument
    const result = resolveInputs(noSecret, {}, new Date('2026-01-25T00:00:00Z'))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.error.code).toBe('INPUT_REQUIRED')
      expect(result.error.input).toBe('secret')
    }
  })

  test('overrides for undeclared inputs are rejected', () => {
    const result = resolveInputs(doc, { nope: 'x' }, new Date('2026-01-25T00:00:00Z'))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('UNKNOWN_OVERRIDE')
  })

  test('previous_month is only valid for month inputs', () => {
    const bad = { ...doc, inputs: { day: { type: 'date', default: 'previous_month' } } } as ParsedDocument
    const result = resolveInputs(bad, {}, new Date('2026-01-25T00:00:00Z'))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error.code).toBe('INPUT_DEFAULT_INVALID')
  })

  test('resolves the Final Plan example against its occurrence time', () => {
    const finalPlanDoc = JSON.parse(
      readFileSync(new URL('../tests/corpus/valid-final-plan.json', import.meta.url), 'utf8'),
    ) as ParsedDocument
    const result = resolveInputs(finalPlanDoc, {}, new Date('2026-01-25T08:00:00Z'))
    expect(result).toEqual({ ok: true, values: { month: '2025-12' } })
  })
})

describe('resolveInputs with remembered values (add-workflow-memory task 1.3)', () => {
  const doc = {
    id: 'wf_memory',
    inputs: {
      page: { type: 'number', default: 1, remember: { add: 1 } },
      tag: { type: 'text', default: 'x' },
    },
  } as unknown as ParsedDocument
  const when = new Date('2026-01-25T00:00:00Z')

  test('the default applies before anything is stored', () => {
    const result = resolveInputs(doc, {}, when, {})
    expect(result).toEqual({ ok: true, values: { page: '1', tag: 'x' } })
  })

  test('a stored value beats the default', () => {
    const result = resolveInputs(doc, {}, when, { page: '8' })
    expect(result).toEqual({ ok: true, values: { page: '8', tag: 'x' } })
  })

  test('an override beats the stored value', () => {
    const result = resolveInputs(doc, { page: '3' }, when, { page: '8' })
    expect(result).toEqual({ ok: true, values: { page: '3', tag: 'x' } })
  })

  test('a stored value for an input that is not remembered is ignored', () => {
    const result = resolveInputs(doc, {}, when, { tag: 'stale' })
    expect(result).toEqual({ ok: true, values: { page: '1', tag: 'x' } })
  })
})
