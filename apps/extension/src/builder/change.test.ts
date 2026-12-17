/** Changing a confirmed step: what the log looks like afterwards (add-ai-judged-steps 6.2, 6.3). */

import { describe, expect, test } from 'vitest'
import type { RecordingStep } from '@bwa/workflow-schema'
import { isChangeable, logUpTo, mergeChanged, openPathBefore, renameValue, userOfValue } from './change'

type Capture = Partial<RecordingStep['capture']>
const step = (id: string, type: string, own: object = {}, capture: Capture = {}): RecordingStep =>
  ({ id, type, target: { locators: [`css=#${id}`] }, ...own, capture: { url: 'https://a.example/', mainFrame: true, locators: [{ locator: `css=#${id}`, matches: 1 }], dataSent: false, ...capture } }) as unknown as RecordingStep

const condition = (reads: string[], otherwise: 'skip' | 'path' = 'skip', join: 'all' | 'any' = 'any') => ({
  condition: { join, otherwise, comparisons: reads.map((read) => ({ read, is: 'contains' as const, value: `v-${read}` })) },
})

/** A condition with two more comparisons, then a step in each path and a shared one. */
const family = [
  step('s1', 'extract', { set: 'a' }, condition(['s1', 's2', 's3'], 'path')),
  step('s2', 'extract', { set: 'b' }, { conditionOf: 's1' }),
  step('s3', 'extract', { set: 'c' }, { conditionOf: 's1' }),
  step('s4', 'extract', { set: 'd' }, { path: { condition: 's1', side: 'then' } }),
  step('s5', 'extract', { set: 'e' }, { path: { condition: 's1', side: 'else' } }),
  step('s6', 'extract', { set: 'f' }),
]
const readsOf = (log: RecordingStep[]) => (log[0]?.capture.condition as { comparisons: Array<{ read: string; value: string }> }).comparisons.map((entry) => `${entry.read}:${entry.value}`)

describe('mergeChanged', () => {
  test('a changed comparison keeps its place among the others, with the join and the choice', () => {
    const start = logUpTo(family, 1)
    expect(readsOf(start)).toEqual(['s1:v-s1'])
    const changed = [
      step('s1', 'extract', { set: 'a' }, { condition: { join: 'any', otherwise: 'path', comparisons: [{ read: 's1', is: 'contains', value: 'v-s1' }, { read: 's2', is: 'equals', value: 'new' }] } }),
      step('s2', 'extract', { set: 'x' }, { conditionOf: 's1' }),
    ]
    const { log, brokenAt } = mergeChanged(family, 1, changed)
    expect(brokenAt).toBeNull()
    expect(readsOf(log)).toEqual(['s1:v-s1', 's2:new', 's3:v-s3'])
    expect(log[0]?.capture.condition).toMatchObject({ join: 'any', otherwise: 'path' })
    expect(log.slice(2)).toEqual(family.slice(2))
  })

  test('a changed condition keeps its further comparisons', () => {
    const { log, brokenAt } = mergeChanged(family, 0, [step('s1', 'extract', { set: 'z' }, { condition: { join: 'all', otherwise: 'skip', comparisons: [{ read: 's1', is: 'empty', value: '' }] } })])
    expect(brokenAt).toBeNull()
    expect(readsOf(log)).toEqual(['s1:', 's2:v-s2', 's3:v-s3'])
    expect(log[0]?.capture.condition).toMatchObject({ join: 'any', otherwise: 'path' })
  })

  test('a condition that becomes something else leaves its comparisons and paths without it', () => {
    expect(mergeChanged(family, 0, [step('s1', 'click')]).brokenAt).toBe(1)
    const plain = mergeChanged(family, 2, [...logUpTo(family, 2), step('s3', 'extract', { set: 'q' })])
    expect(plain.brokenAt).toBe(3)
    expect(readsOf(plain.log)).toEqual(['s1:v-s1', 's2:v-s2'])
  })

  test('starting or giving up a repeat makes its later steps mean something else', () => {
    const each = { each: { locator: 'css=a', count: 3 } }
    const repeated = [step('s1', 'click', {}, each), step('s2', 'extract', { set: 'a' }), step('s3', 'navigate', { url: 'https://a.example/' }, { endsEach: true })]
    expect(mergeChanged(repeated, 0, [step('s1', 'click')]).brokenAt).toBe(1)
    expect(mergeChanged(repeated, 0, [step('s1', 'click', {}, { each: { locator: 'css=b', count: 5 } })]).brokenAt).toBeNull()
    expect(mergeChanged([step('s1', 'click'), step('s2', 'click')], 0, [step('s1', 'click', {}, each)]).brokenAt).toBe(1)
    expect(mergeChanged([step('s1', 'click', {}, each)], 0, [step('s1', 'click')]).brokenAt).toBeNull()
  })

  test('the new step takes the old id, and a new name goes to every use of the value', () => {
    const row = step('s2', 'collect', { values: { URL: '{{page_url}}', text: '{{text}}' }, key: ['URL'], saveAs: 'a.csv' })
    const { log } = mergeChanged([step('s1', 'extract', { set: 'text' }), row], 0, [step('s9', 'extract', { set: 'price' })])
    expect(log[0]).toMatchObject({ id: 's1', set: 'price' })
    expect(log[1]).toMatchObject({ values: { URL: '{{page_url}}', price: '{{price}}' }, key: ['URL'] })
  })
})

describe('the helpers', () => {
  test('a value that is used is found, and renaming leaves other names alone', () => {
    const log = [step('s1', 'extract', { set: 'text' }), step('s2', 'collect', { values: { text: '{{text}}', more: '{{text_2}}' } })]
    expect(userOfValue(log, 0)?.id).toBe('s2')
    expect(userOfValue([log[0] as RecordingStep], 0)).toBeNull()
    expect(renameValue(log, 'text', 'price')[1]).toMatchObject({ values: { price: '{{price}}', more: '{{text_2}}' } })
  })

  test('steps without an element are not changeable', () => {
    expect(isChangeable(step('s1', 'click'))).toBe(true)
    expect(isChangeable(step('s1', 'navigate', { target: undefined, url: 'https://a.example/' }, { a11y: { role: 'link', name: 'Billing' } }))).toBe(true)
    expect(isChangeable(step('s1', 'navigate', { target: undefined, url: 'https://a.example/' }, { endsEach: true }))).toBe(false)
    expect(isChangeable(step('s1', 'click', {}, { pages: { by: 'link', count: 5 } }))).toBe(false)
    expect(isChangeable(step('s1', 'tab', { target: undefined, name: 'Prices' }))).toBe(false)
    expect(isChangeable(step('s1', 'collect', { target: undefined }))).toBe(false)
  })

  test('cutting the log opens the path the next step was made in', () => {
    expect(openPathBefore(family, 4)).toEqual({ condition: 's1', side: 'else' })
    expect(openPathBefore(family, 3)).toEqual({ condition: 's1', side: 'then' })
    expect(openPathBefore(family, 2)).toEqual({ condition: 's1', side: 'then' })
    expect(openPathBefore(family, 5)).toBeNull()
  })
})
