import { describe, expect, test } from 'vitest'
import type { RecordingStep } from '@bwa/workflow-schema'
import type { SavingStep } from './saving'
import { canSave, defaultTicks, hasReads, offeredValues, placeOfSaving, renumberLog, savingScope, ticksOfStep, unsavedReads } from './saving'

const capture = (extra: Record<string, unknown> = {}) => ({ url: 'https://x.example/', mainFrame: true, locators: [{ locator: 'css=h1', matches: 1 }], dataSent: false, ...extra })
const read = (id: string, set: string, extra: Record<string, unknown> = {}): RecordingStep =>
  ({ id, type: 'extract', set, target: { locators: ['css=h1'] }, capture: capture(extra) }) as unknown as RecordingStep
const open = (id: string): RecordingStep => ({ id, type: 'click', capture: capture({ each: { locator: 'css=li a', count: 5 } }) }) as unknown as RecordingStep
const back = (id: string): RecordingStep => ({ id, type: 'navigate', url: 'https://x.example/', capture: capture({ endsEach: true }) }) as unknown as RecordingStep
const save = (id: string, values: Record<string, string>): SavingStep => ({ id, type: 'collect', values, mode: 'append', saveAs: 'Ads', to: 'google_sheet', capture: capture() }) as unknown as SavingStep
const ids = (values: ReadonlyArray<{ id: string }>): string[] => values.map((value) => value.id)

describe('which values the card offers (simplify-saving-data 4.1)', () => {
  test('outside a repeat: what was read, the address and the date; the date is ticked', () => {
    const log = [read('s1', 'price'), read('s2', 'title')]
    const scope = savingScope(log)
    expect(scope).toEqual({ repeatId: null })
    const values = offeredValues(log, scope)
    expect(ids(values)).toEqual(['price', 'title', 'page_url', 'run_date'])
    expect(defaultTicks(values, scope)).toEqual(['price', 'title', 'page_url', 'run_date'])
  })

  test('inside an open repeat: its own values and the address, not the date, not values read outside', () => {
    const log = [read('s1', 'shop'), open('s2'), read('s3', 'title')]
    const scope = savingScope(log)
    expect(scope).toEqual({ repeatId: 's2' })
    const values = offeredValues(log, scope)
    expect(ids(values)).toEqual(['title', 'page_url', 'run_date'])
    expect(defaultTicks(values, scope)).toEqual(['title', 'page_url'])
  })

  test('a value of a repeat that has ended is not offered later, outside or in another repeat', () => {
    const log = [open('s1'), read('s2', 'title'), back('s3'), read('s4', 'total'), open('s5'), read('s6', 'seller')]
    expect(ids(offeredValues(log, { repeatId: null }))).toEqual(['total', 'page_url', 'run_date'])
    expect(ids(offeredValues(log, savingScope(log)))).toEqual(['seller', 'page_url', 'run_date'])
  })

  test('a condition and its comparisons are no values', () => {
    const log = [read('s1', 'cond_1', { condition: { comparisons: [] } }), read('s2', 'price')]
    expect(ids(offeredValues(log, { repeatId: null }))).toEqual(['price', 'page_url', 'run_date'])
  })

  test('the column of a value read in a path is offered like any other', () => {
    const log = [read('s1', 'price', { path: { condition: 's0', side: 'then' } })]
    expect(ids(offeredValues(log, { repeatId: null }))).toContain('price')
  })

  test('two names that give one column are told apart', () => {
    const values = offeredValues([read('s1', 'Date'), read('s2', 'URL')], { repeatId: null })
    expect(values.map((value) => value.column)).toEqual(['Date', 'URL', 'URL 2', 'Date 2'])
  })

  test('a saving step keeps its own scope', () => {
    const log = [open('s1'), read('s2', 'title'), save('s3', { title: '{{title}}' }), back('s4')]
    expect(savingScope(log)).toEqual({ repeatId: 's1' })
  })
})

describe('what is not saved yet', () => {
  test('values read and used by no saving step', () => {
    const log = [read('s1', 'price'), read('s2', 'title'), save('s3', { Price: '{{price}}' })]
    expect(unsavedReads(log)).toEqual(['title'])
    expect(unsavedReads(log.slice(0, 2))).toEqual(['price', 'title'])
  })
  test('nothing read: nothing to save', () => {
    expect(hasReads([])).toBe(false)
    expect(hasReads([read('s1', 'price')])).toBe(true)
  })
  test('"Save data" is offered for a read value, an open repeat, or a step that saves', () => {
    const condition = read('s2', 'cond_1', { condition: { comparisons: [] } })
    expect(canSave([])).toBe(false)
    expect(canSave([condition])).toBe(false)
    expect(canSave([read('s1', 'price')])).toBe(true)
    expect(canSave([open('s1'), condition])).toBe(true)
    expect(canSave([open('s1'), condition, back('s3')])).toBe(false)
    expect(canSave([open('s1'), save('s2', { URL: '{{page_url}}' }), back('s3')])).toBe(true)
  })
  test('the ticks of a step', () => {
    expect(ticksOfStep(save('s1', { URL: '{{page_url}}', Price: '{{price}}' }))).toEqual(['page_url', 'price'])
  })
})

describe('where the saving step goes', () => {
  const values = offeredValues([read('s1', 'a'), read('s2', 'b'), read('s3', 'c')], { repeatId: null })
  test('right after the last value it saves', () => {
    const withoutIt = [read('s1', 'a'), read('s2', 'b'), read('s3', 'c')]
    expect(placeOfSaving(withoutIt, 1, values.filter((v) => v.id === 'c'))).toBe(3)
    expect(placeOfSaving(withoutIt, null, values.filter((v) => v.id === 'a'))).toBe(3)
  })
  test('never before the place it had', () => {
    const withoutIt = [read('s1', 'a'), read('s2', 'b'), read('s3', 'c')]
    expect(placeOfSaving(withoutIt, 2, values.filter((v) => v.id === 'a'))).toBe(2)
  })
  test('renumbering gives every step its place again and follows what names another step', () => {
    const log = [read('s1', 'a'), read('s7', 'b', { path: { condition: 's1', side: 'then' } })]
    const result = renumberLog(log)
    expect(result.log.map((step) => step.id)).toEqual(['s1', 's2'])
    expect(result.ids.get('s7')).toBe('s2')
  })
})
