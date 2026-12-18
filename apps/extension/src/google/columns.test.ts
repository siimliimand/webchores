import { describe, expect, test } from 'vitest'
import { duplicateColumns, matchingOf, plainName, suggestColumns } from './columns'

describe('suggesting columns (simplify-saving-data, 3.3)', () => {
  test('case, separators and spaces do not matter', () => {
    expect(suggestColumns(['job_type'], ['Job type'])).toEqual([{ value: 'job_type', column: 'Job type' }])
    expect(suggestColumns(['Job-Type'], ['JOB TYPE'])).toEqual([{ value: 'Job-Type', column: 'JOB TYPE' }])
  })
  test('accents do not matter', () => {
    expect(suggestColumns(['toode'], ['Hind', 'Tóode'])).toEqual([{ value: 'toode', column: 'Tóode' }])
    expect(plainName('Töö tüüp')).toBe('tootuup')
  })
  test('no match leaves the value open', () => {
    expect(suggestColumns(['price'], ['Hind', 'Nimi'])).toEqual([{ value: 'price', column: null }])
  })
  test('a name that stands twice is never suggested', () => {
    expect(duplicateColumns(['Price', 'Title', 'price'])).toEqual(['Price'])
    expect(suggestColumns(['price', 'title'], ['Price', 'Title', 'price'])).toEqual([{ value: 'price', column: null }, { value: 'title', column: 'Title' }])
  })
  test('two values never go to one column', () => {
    expect(suggestColumns(['Price', 'price'], ['Price'])).toEqual([{ value: 'Price', column: 'Price' }, { value: 'price', column: null }])
  })
  test('only values with a column are kept in the map', () => {
    expect(matchingOf(suggestColumns(['title', 'price'], ['Title']))).toEqual({ title: 'Title' })
  })
})
