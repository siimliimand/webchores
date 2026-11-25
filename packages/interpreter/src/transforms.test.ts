import { describe, expect, test } from 'vitest'
import { runTransform } from './transforms'

function run(fn: Parameters<typeof runTransform>[0], args: Record<string, string>) {
  return runTransform(fn, args)
}

describe('format_date', () => {
  test('parses ISO and re-formats with tokens', () => {
    expect(run('format_date', { value: '2026-02-14T10:30:00Z', to: 'DD.MM.YYYY' })).toEqual({
      ok: true,
      value: '14.02.2026',
    })
  })

  test('parses a month and formats a compact date', () => {
    expect(run('format_date', { value: '2026-02', from: 'YYYY-MM', to: 'MM/YYYY' })).toEqual({
      ok: true,
      value: '02/2026',
    })
  })

  test('parses local formats into ISO-style output', () => {
    expect(run('format_date', { value: '14.02.2026', from: 'DD.MM.YYYY', to: 'YYYY-MM-DD' })).toEqual({
      ok: true,
      value: '2026-02-14',
    })
    expect(run('format_date', { value: '02/14/2026', from: 'MM/DD/YYYY', to: 'YYYY-MM-DD' })).toEqual({
      ok: true,
      value: '2026-02-14',
    })
  })

  test('supports two-digit years', () => {
    expect(run('format_date', { value: '2026-02-14', from: 'YYYY-MM-DD', to: 'DD.MM.YY' })).toEqual({
      ok: true,
      value: '14.02.26',
    })
  })

  test('rejects unparsable values and unknown formats', () => {
    expect(run('format_date', { value: 'next tuesday' }).ok).toBe(false)
    expect(run('format_date', { value: '2026-13-01', from: 'YYYY-MM-DD' }).ok).toBe(false)
    expect(run('format_date', { value: '2026-02', from: 'MM/DD/YYYY' }).ok).toBe(false)
    expect(run('format_date', { value: '2026-02-14', from: 'YYYY/MM/DD' }).ok).toBe(false)
    expect(run('format_date', {}).ok).toBe(false)
  })

  test('defaults: ISO in, YYYY-MM-DD out', () => {
    expect(run('format_date', { value: '2026-02-14' })).toEqual({ ok: true, value: '2026-02-14' })
  })
})

describe('parse_number', () => {
  test('normalises anglo format by default', () => {
    expect(run('parse_number', { value: '1,234.56' })).toEqual({ ok: true, value: '1234.56' })
  })

  test('normalises European format', () => {
    expect(run('parse_number', { value: '1.234,56', decimal: ',' })).toEqual({ ok: true, value: '1234.56' })
  })

  test('ignores whitespace and keeps digits verbatim (no float round-trip)', () => {
    expect(run('parse_number', { value: ' 1 234 ' })).toEqual({ ok: true, value: '1234' })
    expect(run('parse_number', { value: '-12.50' })).toEqual({ ok: true, value: '-12.50' })
  })

  test('rejects garbage and conflicting separators', () => {
    expect(run('parse_number', { value: 'twelve' }).ok).toBe(false)
    expect(run('parse_number', { value: '1.234', decimal: '.', thousands: '.' }).ok).toBe(false)
    expect(run('parse_number', { value: '', }).ok).toBe(false)
    expect(run('parse_number', { value: '1,2', decimal: 'x' }).ok).toBe(false)
  })
})

describe('regex', () => {
  test('returns the full match without a group', () => {
    expect(run('regex', { value: 'Stmt 2026-02.pdf', pattern: 'Stmt \\d{4}-\\d{2}' })).toEqual({
      ok: true,
      value: 'Stmt 2026-02',
    })
  })

  test('returns a numbered capture group', () => {
    expect(run('regex', { value: 'Stmt 2026-02.pdf', pattern: 'Stmt (\\d{4})-(\\d{2})', group: '2' })).toEqual({
      ok: true,
      value: '02',
    })
  })

  test('returns a named capture group', () => {
    expect(
      run('regex', { value: 'Balance: 1.234,56 EUR', pattern: 'Balance:\\s*(?<amount>[\\d.,]+)', group: 'amount' }),
    ).toEqual({ ok: true, value: '1.234,56' })
  })

  test('no match, bad pattern and unknown group fail', () => {
    expect(run('regex', { value: 'abc', pattern: 'x+' }).ok).toBe(false)
    expect(run('regex', { value: 'abc', pattern: '(' }).ok).toBe(false)
    expect(run('regex', { value: 'abc', pattern: '(a)', group: '2' }).ok).toBe(false)
    expect(run('regex', { value: 'abc', pattern: '(?<z>a)', group: 'missing' }).ok).toBe(false)
  })
})

describe('table_lookup', () => {
  const table = JSON.stringify({ DE: 'Germany', AT: 'Austria', n: 42 })

  test('hits a key and stringifies the value', () => {
    expect(run('table_lookup', { table, key: 'DE' })).toEqual({ ok: true, value: 'Germany' })
    expect(run('table_lookup', { table, key: 'n' })).toEqual({ ok: true, value: '42' })
  })

  test('uses the fallback on a miss', () => {
    expect(run('table_lookup', { table, key: 'CH', fallback: 'Switzerland' })).toEqual({
      ok: true,
      value: 'Switzerland',
    })
  })

  test('a miss without fallback, bad JSON and non-object tables fail', () => {
    expect(run('table_lookup', { table, key: 'CH' }).ok).toBe(false)
    expect(run('table_lookup', { table: '{nope', key: 'DE' }).ok).toBe(false)
    expect(run('table_lookup', { table: '[1,2]', key: '0' }).ok).toBe(false)
    expect(run('table_lookup', { key: 'DE' }).ok).toBe(false)
  })
})
